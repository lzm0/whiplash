'use strict';
const D = config.duration,
  sections = config.sections,
  names = ['Original', 'Remake', 'Ref backing'];
const keys = ['a', 'b', 'i'];
const contexts = [
  'Original song with vocals',
  '16 stacked SuperCollider instruments in WebAssembly',
  'Official instrumental',
];
const $ = (id) => document.getElementById(id);
const root = $('timeline'),
  canvas = root.querySelector('canvas'),
  g = canvas.getContext('2d');
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const stamp = (s, precise = false) =>
  Math.floor(s / 60) +
  ':' +
  String(Math.floor(s % 60)).padStart(2, '0') +
  (precise ? '.' + Math.floor((s * 10) % 10) : '');
const chapter = (s) => {
  let i = 0;
  while (i + 1 < sections.length && s >= sections[i + 1][0]) i++;
  return i;
};
const bounds = (index) => [sections[index][0], sections[index + 1]?.[0] ?? D];
const accent = getComputedStyle(document.documentElement).getPropertyValue('--light').trim();
let selected = 1,
  loop = 'off',
  loopId = 0,
  currentSection = -1,
  muted = false,
  playing = false;
let tabNav = false;
let cursor = 0,
  ctx,
  master,
  active = null,
  version = 0,
  ticket = 0,
  seekTick = 0,
  dragTo = null;
const cache = new Map();
const form = $('seek'),
  volume = $('vol');
form.max = String(D);
$('duration').textContent = stamp(D).padStart(5, '0');
$('total').textContent = ' / ' + stamp(D);
const labels = names.map((name, i) => {
  const button = document.createElement('button');
  button.innerHTML = '<kbd aria-hidden="true">' + keys[i].toUpperCase() + '</kbd>' + name;
  button.title = contexts[i] + ' (' + keys[i].toUpperCase() + ')';
  button.setAttribute('aria-label', name);
  button.setAttribute('aria-keyshortcuts', keys[i]);
  button.setAttribute('aria-pressed', i === selected);
  button.onclick = () => choose(i);
  $('tracks').append(button);
  return button;
});
const cards = sections.map(([time, name], i) => {
  const button = document.createElement('button'),
    label = document.createElement('span');
  label.className = 'time';
  label.textContent = stamp(time).padStart(5, '0');
  button.append(label, document.createTextNode(name));
  button.title = 'Jump to ' + name + ' at ' + stamp(time, true);
  button.onclick = () => jump(time);
  $('chapters').append(button);
  return button;
});

function position(at) {
  if (!active) return cursor;
  const t = active.offset + Math.max(0, (at ?? ctx.currentTime) - active.when);
  const span = active.span;
  return span ? span[0] + ((t - span[0]) % (span[1] - span[0])) : Math.min(t, D);
}
function playSpan() {
  return loop === 'section' ? bounds(loopId) : loop === 'all' ? [0, D] : null;
}
// Measured spectra are independent of audio decoding, so a paused seek can
// immediately show the same time interval on any of the three sources.
const waterfall = (() => {
  const surface = $('surface'),
    ctx = surface.getContext('2d'),
    tip = $('readout');
  const { bins, fps, lo, hi, floor } = config.spectrum;
  const rows = config.spectra.map((encoded) => {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(encoded);
    const raw = atob(encoded),
      result = new Uint8Array(raw.length);
    for (let i = 0; i < result.length; i++) result[i] = raw.charCodeAt(i);
    return result;
  });
  const logRange = Math.log(hi / lo),
    frac = (f) => Math.log(f / lo) / logRange;
  const resetYaw = 0.27,
    resetTilt = 0.73,
    maxYaw = 0.96;
  const times = [...document.querySelectorAll('[data-seconds]')];
  let yaw = resetYaw,
    tilt = resetTilt,
    span = 4,
    drag = null,
    pointer = null,
    lastKey = '';
  let focus = false,
    lastClock = -1,
    visible = true;
  // Scrolling through an instrument listing should not keep painting a
  // full-size canvas above it. The next frame uses the live audio clock.
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) {
        lastKey = '';
        redraw();
      }
    }).observe(surface);
  }
  // Allow a partial frame at each end of a section when it loops.
  const maxSpan = Math.max(...times.map((b) => Number(b.dataset.seconds)));
  const capacity = Math.ceil(maxSpan * fps) + 2 + Math.ceil(maxSpan);
  let x1 = new Float32Array(capacity),
    y1 = new Float32Array(capacity);
  let x0 = new Float32Array(capacity),
    y0 = new Float32Array(capacity);
  const across = new Float64Array(capacity),
    seconds = new Float64Array(capacity);
  const frameIndex = new Int32Array(capacity),
    nextFrame = new Int32Array(capacity);
  const blend = new Float32Array(capacity),
    energy = new Float32Array(capacity);
  function timeGrid(t, loopSpan) {
    let n = 0,
      offset = 0,
      start = t;
    const last = rows[0].length - bins;
    function sample(elapsed, time) {
      across[n] = elapsed / span;
      seconds[n] = time;
      const exact = time * fps,
        k = Math.floor(exact + 1e-8);
      frameIndex[n] = time >= D ? -1 : Math.min(k * bins, last);
      nextFrame[n] = Math.min((k + 1) * bins, last);
      blend[n++] = Math.max(0, exact - k);
    }
    // Retain every measured peak. Interpolate between frames at the moving
    // edges of the window and at the start of each repeated section.
    while (offset < span) {
      if (loopSpan && start >= loopSpan[1])
        start = loopSpan[0] + ((start - loopSpan[1]) % (loopSpan[1] - loopSpan[0]));
      sample(offset, start);
      const end = loopSpan ? offset + (loopSpan[1] - start) : Infinity;
      for (
        let k = Math.floor(start * fps + 1e-8) + 1;
        k / fps - start + offset < Math.min(span, end) - 1e-9;
        k++
      ) {
        sample(offset + (k / fps - start), k / fps);
      }
      if (end >= span - 1e-9) {
        sample(span, Math.abs(end - span) < 1e-9 ? loopSpan[0] : start + (span - offset));
        break;
      }
      offset = end;
      start = loopSpan[0];
    }
    return n;
  }

  // Orthographic orbit. Size the three axes once per viewport, independent
  // of orientation. The midpoint of the volume stays at the canvas center.
  function camera(w, h, compact) {
    const diag = w - (compact ? 82 : 106),
      room = h - 46;
    const time = diag / Math.hypot(1, 0.8),
      depth = 0.8 * time,
      level = 0.34 * room;
    // Projected vertical span is at most diag*sin(a) + level*cos(a).
    // A wide, shallow player needs a lower viewing angle than a tall one.
    const radius = Math.hypot(diag, level);
    const fit = Math.asin(Math.min(1, room / radius)) - Math.atan2(level, diag);
    // On tall screens stop before the front baseline rolls back toward
    // the center. Use the worst-case yaw so turning never changes pitch.
    const horizon = Math.atan2(depth * Math.cos(maxYaw), level);
    const elevation = tilt * Math.min(fit, horizon);
    const sy = Math.sin(yaw),
      cy = Math.cos(yaw),
      st = Math.sin(elevation);
    const tx = time * cy,
      ty = time * sy * st,
      zx = depth * sy,
      zy = -depth * cy * st;
    const lift = level * Math.cos(elevation);
    const ox = w / 2,
      oy = h / 2 - 2;
    function point(u, v, z) {
      return [
        ox + tx * (u - 0.5) + zx * (z - 0.5),
        oy + ty * (u - 0.5) + zy * (z - 0.5) - lift * (v - 0.5),
      ];
    }
    // The mesh, axes and hit testing use exactly the same projection.
    function ridge(z, bin, source, count) {
      const x = ox + zx * (z - 0.5),
        y = oy + zy * (z - 0.5);
      for (let i = 0; i < count; i++) {
        const a = frameIndex[i],
          f = blend[i];
        energy[i] = a < 0 ? 0 : ((1 - f) * source[a + bin] + f * source[nextFrame[i] + bin]) / 255;
        x1[i] = x + tx * (across[i] - 0.5);
        y1[i] = y + ty * (across[i] - 0.5) - lift * (energy[i] - 0.5);
      }
    }
    return { point, ridge, lift, tx, ty, zx, zy };
  }

  // Gradients and projected endpoints only depend on the camera, never
  // on the moving time samples. Keep one view, including during rotation.
  let viewKey = '',
    view;
  function makeView(w, h, compact) {
    const projection = camera(w, h, compact);
    const n = Math.min(bins - 1, compact ? 54 : 100, Math.round(h * 0.29));
    const bands = [];
    for (let r = 0; r <= n; r++) {
      const front = r === 0,
        bin = Math.round((r * (bins - 1)) / n),
        z = bin / (bins - 1);
      const base = projection.point(0, 0, z),
        end = projection.point(1, 0, z),
        high = projection.point(0.5, 1, z);
      const slope = (end[1] - base[1]) / (end[0] - base[0]);
      const baseY = base[1] + slope * (high[0] - base[0]);
      const length = (baseY - high[1]) / (1 + slope * slope);
      const gradient = () =>
        ctx.createLinearGradient(high[0], baseY, high[0] + slope * length, baseY - length);
      const yGrad = gradient(),
        edge = gradient();
      const colors = front
        ? ['#0a1b13', '#124325', '#227637', '#6cdb42']
        : ['#0c1713', '#103321', '#19672e', '#459436'];
      for (let i = 0; i < 4; i++) yGrad.addColorStop(i / 3, colors[i]);
      edge.addColorStop(0, front ? '#49bc3a' : '#205032');
      edge.addColorStop(0.26, front ? '#6dff44' : '#258245');
      edge.addColorStop(0.55, front ? '#a2ff79' : '#56ed50');
      edge.addColorStop(0.8, front ? '#d5ffb2' : '#97ff50');
      edge.addColorStop(1, '#edffd8');
      const fade = front ? 1 : 1 - z * 0.57;
      bands.push({
        front,
        bin,
        z,
        base,
        end,
        yGrad,
        edge,
        fade,
        cross: 'rgba(117,240,127,' + 0.16 * fade + ')',
      });
    }
    return { ...projection, bands, n };
  }
  function paint(t, idx, loopSpan) {
    if (!visible) return;
    const w = surface.clientWidth,
      h = surface.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const clock = performance.now();
    const key = [
      idx,
      mixRevision,
      w,
      h,
      span,
      yaw,
      tilt,
      loopSpan,
      pointer?.x,
      pointer?.y,
      dpr,
    ].join(',');
    if (key === lastKey && clock - lastClock < 14.5 && playing) return;
    lastKey = key;
    lastClock = clock;
    if (surface.width !== Math.round(w * dpr) || surface.height !== Math.round(h * dpr)) {
      surface.width = Math.round(w * dpr);
      surface.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const compact = w < 570,
      src = idx === 1 && customVisual() ? mixPixels : rows[idx];
    const geometry = [w, h, dpr, yaw, tilt].join(',');
    if (geometry !== viewKey) {
      view = makeView(w, h, compact);
      viewKey = geometry;
    }
    const { point: P, ridge, lift, tx, ty, zx, zy, bands, n } = view;
    const font = (compact ? '9' : '10.5') + 'px ui-monospace,Menlo,Consolas,monospace';
    function label(str, x, y, color = '#aab2b0', align = 'center') {
      ctx.font = font;
      ctx.fillStyle = color;
      ctx.textAlign = align;
      ctx.textBaseline = 'middle';
      ctx.strokeStyle = '#0d1110';
      ctx.lineWidth = 3;
      ctx.strokeText(str, x, y);
      ctx.fillText(str, x, y);
    }
    function line(a, b, c = '#394640', width = 1) {
      ctx.beginPath();
      ctx.moveTo(...a);
      ctx.lineTo(...b);
      ctx.strokeStyle = c;
      ctx.lineWidth = width;
      ctx.stroke();
    }
    const axisLength = Math.hypot(zx, zy);
    const hz =
      axisLength < 44 ? [lo, hi] : axisLength < 112 ? [lo, 500, hi] : [lo, 100, 500, 2000, hi];
    const ticks = tx < 132 ? 2 : compact || tx < 310 ? 4 : Math.max(4, span);
    const dbTicks =
      lift < 32 ? [0, -84] : compact || lift < 65 ? [0, -42, -84] : [0, -21, -42, -63, -84];
    const levelEnd = yaw < 0 ? 1 : 0,
      bandEnd = 1 - levelEnd,
      dir = yaw < 0 ? -1 : 1;
    // Reference planes for level, frequency and elapsed time.
    for (const db of dbTicks) {
      const v = 1 - db / floor;
      line(P(levelEnd, v, 0), P(levelEnd, v, 1), '#29342e', 0.8);
      line(P(0, v, 1), P(1, v, 1), '#252e2b', 0.8);
    }
    for (const f of hz) {
      const z = frac(f);
      line(P(levelEnd, 0, z), P(levelEnd, 1, z), '#25322d', 0.8);
      line(P(0, 0, z), P(1, 0, z), '#34503d', 0.8);
    }
    for (let i = 0; i <= ticks; i++) {
      const u = i / ticks;
      line(P(u, 0, 1), P(u, 1, 1), '#232c29', 0.75);
      line(P(u, 0, 0), P(u, 0, 1), '#31483a', 0.8);
    }
    const count = timeGrid(t, loopSpan);
    const interval = Math.max(1, Math.round((span * fps) / (compact ? 30 : 64)));
    const rim = new Path2D(),
      sideIndex = bandEnd * (count - 1);
    let nearest = null,
      minDist = compact ? 21 * 21 : 15 * 15;
    const probe = pointer && !drag;
    // Draw high frequencies first so lower bands occlude the distant ridges.
    for (let r = n; r >= 0; r--) {
      const { front, bin, z, base, end, yGrad, edge, fade, cross } = bands[r];
      ridge(z, bin, src, count);
      if (r === n) rim.moveTo(x1[sideIndex], y1[sideIndex]);
      else rim.lineTo(x1[sideIndex], y1[sideIndex]);
      const contour = new Path2D();
      contour.moveTo(x1[0], y1[0]);
      for (let i = 1; i < count; i++) contour.lineTo(x1[i], y1[i]);
      const curtain = new Path2D(contour);
      curtain.lineTo(...end);
      curtain.lineTo(...base);
      curtain.closePath();
      // A nearer profile can hide the previously selected ridge.
      if (nearest && ctx.isPointInPath(curtain, nearest.x * dpr, nearest.y * dpr)) {
        nearest = null;
        minDist = compact ? 441 : 225;
      }
      ctx.globalAlpha = front ? 0.97 : 0.93;
      ctx.fillStyle = yGrad;
      ctx.fill(curtain);
      ctx.globalAlpha = 1;
      if (r < n) {
        ctx.beginPath();
        for (let i = 0; i < count; i += interval) {
          ctx.moveTo(x1[i], y1[i]);
          ctx.lineTo(x0[i], y0[i]);
        }
        ctx.lineWidth = 0.6;
        ctx.strokeStyle = cross;
        ctx.stroke();
      }
      ctx.globalAlpha = fade;
      ctx.strokeStyle = edge;
      ctx.lineWidth = front ? 1.75 : compact ? 0.78 : 1.04;
      ctx.stroke(contour);
      ctx.globalAlpha = 1;
      if (probe) {
        for (let i = 0; i < count; i++) {
          if (frameIndex[i] < 0) continue;
          const dist = (x1[i] - pointer.x) ** 2 + (y1[i] - pointer.y) ** 2;
          if (dist < minDist) {
            minDist = dist;
            nearest = {
              x: x1[i],
              y: y1[i],
              onRim: i === sideIndex,
              hz: lo * Math.exp(logRange * z),
              time: seconds[i],
              db: floor * (1 - energy[i]),
              contour,
            };
          }
        }
      }
      const prevX = x0,
        prevY = y0;
      x0 = x1;
      y0 = y1;
      x1 = prevX;
      y1 = prevY;
    }
    // Join the visible ends of the ridges. Without this face the far
    // profiles show through the side of the plot as it turns.
    if (Math.abs(zx) > 1) {
      const wall = new Path2D(rim);
      wall.lineTo(...P(bandEnd, 0, 0));
      wall.lineTo(...P(bandEnd, 0, 1));
      wall.closePath();
      const [x, y] = P(bandEnd, 0, 0.5),
        k = (lift * zx) / (axisLength * axisLength);
      const fill = ctx.createLinearGradient(x, y, x + zy * k, y - zx * k);
      fill.addColorStop(0, '#0b1811');
      fill.addColorStop(0.55, '#103722');
      fill.addColorStop(1, '#226a30');
      ctx.fillStyle = fill;
      ctx.fill(wall);
      ctx.strokeStyle = '#52bf52';
      ctx.lineWidth = 1;
      ctx.stroke(rim);
      if (nearest && !nearest.onRim && ctx.isPointInPath(wall, nearest.x * dpr, nearest.y * dpr))
        nearest = null;
    }
    line(P(0, 0, 0), P(1, 0, 0), '#5b8564', 1);
    // Put the scales on the outer edges when the viewpoint crosses center.
    line(P(levelEnd, 0, 0), P(levelEnd, 1, 0), '#51635a', 0.9);
    line(P(bandEnd, 0, 0), P(bandEnd, 0, 1), '#51635a', 0.9);
    const align = dir > 0 ? 'right' : 'left';
    for (const db of dbTicks) {
      const [x, y] = P(levelEnd, 1 - db / floor, 0);
      line([x - 4 * dir, y], [x, y], '#748477');
      label(String(db), x - 7 * dir, y, '#a3ada9', align);
    }
    const [lx, ly] = P(levelEnd, 1, 0);
    label('dBFS', lx - 4 * dir, ly - 13, '#909e97', align);
    for (let i = 0; i <= ticks; i++) {
      const [x, y] = P(i / ticks, 0, 0);
      line([x, y], [x, y + 4], '#7b9283');
      label(i ? '+' + (span * i) / ticks + 's' : 'NOW', x, y + 14, i ? '#aab2b0' : accent);
    }
    for (const f of hz) {
      const [x, y] = P(bandEnd, 0, frac(f));
      const dx = (-zy * dir) / axisLength,
        dy = Math.abs(zx) / axisLength;
      line([x, y], [x + 4 * dx, y + 4 * dy], '#6f8576');
      const pad = f === lo ? 7 + 9 * dy : 6;
      label(
        (f >= 1000 ? f / 1000 + 'k' : f) + (f === lo ? ' Hz' : ''),
        x + pad * dir,
        y + dy * 9,
        '#a3ada9',
        dir > 0 ? 'left' : 'right',
      );
    }
    tip.hidden = !nearest;
    if (nearest) {
      const { x, y, hz, time, db } = nearest;
      // Trace the inspected band even where other ridges hide it.
      ctx.strokeStyle = '#06190cbb';
      ctx.lineWidth = 3.5;
      ctx.stroke(nearest.contour);
      ctx.strokeStyle = '#dcffb7';
      ctx.lineWidth = 1.6;
      ctx.stroke(nearest.contour);
      ctx.fillStyle = '#fff';
      ctx.strokeStyle = '#143418';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
      tip.innerHTML =
        '<b>' +
        Math.round(hz).toLocaleString('en-US') +
        ' Hz</b> &nbsp; ' +
        (db < floor + 0.2 ? '≤ ' + floor : db.toFixed(1)) +
        ' dBFS &nbsp; ' +
        stamp(time, true);
      tip.style.left = clamp(x - tip.offsetWidth / 2, 6, w - tip.offsetWidth - 6) + 'px';
      tip.style.top = (y > 40 ? y - 36 : y + 11) + 'px';
    }
  }

  function reset() {
    drag = null;
    yaw = resetYaw;
    tilt = resetTilt;
    pointer = null;
    redraw();
  }
  function rotate(dx, dy) {
    // Pull the near edge along with the hand. Apply incremental motion so
    // reversing direction at an orbit limit takes effect immediately.
    yaw = clamp(yaw - dx, -maxYaw, maxYaw);
    tilt = clamp(tilt + dy, 0.21, 1);
    pointer = null;
    redraw();
  }
  function expand(value) {
    focus = value;
    document.body.classList.toggle('enlarged', focus);
    const btn = $('zoomView');
    btn.setAttribute('aria-pressed', focus);
    btn.title = focus ? 'Restore view (Esc)' : 'Expand spectrogram';
    btn.setAttribute('aria-label', focus ? 'Restore view' : btn.title);
    btn
      .querySelector('path')
      .setAttribute(
        'd',
        focus ? 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5' : 'M9 4H4v5M15 4h5v5M4 15v5h5m11-5v5h-5',
      );
    requestAnimationFrame(() => {
      if (focus) window.scrollTo(0, 0);
      else btn.scrollIntoView({ block: 'nearest' });
      redraw();
    });
  }
  times.forEach(
    (btn) =>
      (btn.onclick = () => {
        span = Number(btn.dataset.seconds);
        times.forEach((b) => b.setAttribute('aria-pressed', b === btn));
        redraw();
      }),
  );
  $('homeView').onclick = reset;
  $('zoomView').onclick = () => expand(!focus);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && focus) expand(false);
  });
  surface.addEventListener('keydown', (e) => {
    if (e.key === 'Home') reset();
    else if (e.key.startsWith('Arrow')) {
      const step = e.shiftKey ? 0.14 : 0.055;
      rotate(
        e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0,
        e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0,
      );
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });
  surface.addEventListener('pointerdown', (e) => {
    if (drag || !e.isPrimary || e.button !== 0) return;
    surface.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moving: false };
    pointer = null;
    redraw();
  });
  function grab(e) {
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y;
    if (!dx && !dy) return;
    drag.moving = true;
    drag.x = e.clientX;
    drag.y = e.clientY;
    rotate((dx * 2.6) / surface.clientWidth, (dy * 1.2) / surface.clientHeight);
  }
  surface.addEventListener('pointermove', (e) => {
    if (!e.isPrimary) return;
    if (drag) {
      if (e.pointerId === drag.id) grab(e);
    } else if (e.pointerType !== 'touch') {
      pointer = { x: e.offsetX, y: e.offsetY };
      redraw();
    }
  });
  surface.addEventListener('pointerup', (e) => {
    if (e.pointerId !== drag?.id) return;
    grab(e);
    if (!drag.moving) pointer = { x: e.offsetX, y: e.offsetY };
    drag = null;
    redraw();
  });
  function cancel(e) {
    if (e.pointerId === drag?.id) {
      drag = null;
      pointer = null;
      redraw();
    }
  }
  surface.addEventListener('pointercancel', cancel);
  surface.addEventListener('lostpointercapture', cancel);
  surface.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'touch') {
      pointer = null;
      redraw();
    }
  });
  surface.addEventListener('dblclick', reset);
  new ResizeObserver(redraw).observe(surface);
  return paint;
})();

const layerMap = {
  kick: { name: 'Kick', text: 'Follow the attack and the low thump on each downbeat.' },
  bass: {
    name: 'Bass',
    text: 'Listen for the short bass notes between kicks.',
    preset: 'BS Whiplash',
  },
  brass: {
    name: 'Brass',
    text: 'Listen to the edge of the opening notes and the decay between them.',
    preset: 'LD Mighty Brass',
  },
  lead: {
    name: 'Lead',
    text: 'Follow the repeated hook through both breaks.',
    preset: 'LD Whiplash',
  },
  clap: { name: 'Clap', text: 'Listen for the backbeat above the kick.' },
  hat: { name: 'Hi-hat', text: 'Compare the short ticks with the longer open hits.' },
  snare: { name: 'Snare', text: 'Follow the strokes as the rolls build in intensity.' },
  sweep: { name: 'Sweep', text: 'Listen for the rise into each transition.' },
  shaker: { name: 'Shaker', text: 'Listen for the softer taps between the other drum hits.' },
  horn: {
    name: 'Horn',
    text: 'Follow the short horn accents after the intro.',
    preset: 'BR Real Horn Stab',
  },
  pluck: {
    name: 'Pluck',
    text: 'Listen for the quick turnaround at the end of each phrase.',
    preset: 'PL mini X',
  },
  stab: { name: 'Stab', text: 'Follow the rhythm of the short chords in the bridge.' },
  pad: { name: 'Pad', text: 'Listen for the sustained harmony underneath the short chords.' },
  subdrop: { name: 'Subdrop', text: 'Follow the falling low note at the end of the bridge.' },
  whistle: { name: 'Whistle', text: 'Listen for the high glide over the bass.' },
  bell: { name: 'Bell', text: 'Listen for the ringing tail above the subdrop.' },
};
// Bits follow the order of the sixteen instrument buses in the analysis.
const allLayers = config.activity.layers,
  DEFAULT_MIX = (1 << allLayers.length) - 1;
let mixMask = DEFAULT_MIX,
  mixRevision = 0,
  beforeSolo = null;
const enabled = (i) => !!(mixMask & (1 << i));
function toggleSolo(i) {
  const single = 1 << i;
  if (beforeSolo !== null && mixMask === single) setMix(beforeSolo);
  else setMix(single, beforeSolo ?? mixMask);
}
function setMix(mask, restore = null) {
  if (selected !== 1) return;
  beforeSolo = restore;
  if (mask === mixMask) {
    renderMixControls(1);
    return;
  }
  mixMask = mask;
  mixRevision++;
  renderMixControls(1);
  lastFrame = -1;
  if (playing) {
    if (active?.mix && active.index === selected && active.request === version) {
      // Keep the common clock running and ramp individual buses to avoid clicks.
      active.buses.forEach((bus, i) =>
        bus.gain.setTargetAtTime(+enabled(i), ctx.currentTime, 0.004),
      );
    } else schedule();
  }
  if (mask !== DEFAULT_MIX) loadMixAnalysis();
  redraw();
}
$('resetMix').onclick = () => setMix(DEFAULT_MIX);
function renderMixControls(track) {
  const editable = track === 1;
  const n = allLayers.filter((_, i) => enabled(i)).length;
  const edited = editable && mixMask !== DEFAULT_MIX;
  $('mixNote').textContent = edited
    ? customVisual()
      ? n > 1
        ? 'Estimated mix'
        : n
          ? 'Single instrument'
          : 'Muted'
      : 'Full remake spectrum'
    : '';
  $('mixNote').hidden = !edited;
  $('mixBar').hidden = !editable || codeLayers.hidden;
  $('resetMix').disabled = !edited;
  const focus = beforeSolo !== null ? layerViews.find((_, i) => enabled(i)) : null;
  const listen = $('hearSolo');
  listen.hidden = !focus;
  if (focus) {
    const threshold = Math.min(-31, Math.max(...focus.data.level) - 8);
    const t = Math.max(0, focus.data.level.findIndex((x) => x > threshold) / fps - 0.045);
    listen.textContent = 'Play at ' + stamp(t, true);
    listen.title = 'Jump to the first ' + focus.meta.name.toLowerCase() + ' phrase';
    listen.onclick = () => {
      if (loop === 'section') loopId = chapter(t);
      schedule(t);
    };
  }
  $('mixStatus').textContent = !editable
    ? ''
    : focus
      ? focus.meta.name + ' solo'
      : n === 0
        ? 'All instruments muted'
        : n + ' of ' + allLayers.length + ' instruments on';
  layerViews.forEach(({ layer, meta, toggle, solo }, i) => {
    const isolated = beforeSolo !== null && enabled(i);
    toggle.hidden = solo.hidden = !editable;
    toggle.setAttribute('aria-checked', String(enabled(i)));
    toggle.title = (enabled(i) ? 'Mute ' : 'Enable ') + meta.name.toLowerCase();
    solo.setAttribute('aria-pressed', String(isolated));
    solo.title = isolated ? 'Restore previous mix' : 'Hear only ' + meta.name.toLowerCase();
    layer.classList.toggle('off', editable && !enabled(i));
  });
}

// Approximate custom spectra by adding the powers of the audible stems.
// Keep the measured spectra for the three unmodified comparison tracks.
let mixData = null,
  loadingMix = null,
  computedMask = -1;
const spectrumSize = Math.ceil(D * config.spectrum.fps) * config.spectrum.bins;
const mixPixels = new Uint8Array(spectrumSize),
  mixWave = new Uint8Array(config.waves[1].length);
const toPower = Float64Array.from({ length: 256 }, (_, i) =>
  i === 0 ? 0 : 10 ** ((config.spectrum.floor * (1 - i / 255)) / 10),
);
async function loadMixAnalysis() {
  if (mixData || loadingMix || !window.DecompressionStream) return;
  loadingMix = true;
  try {
    const response = await fetch('mix/levels.bin');
    if (!response.ok) throw Error('Layer analysis unavailable');
    const bytes = new Uint8Array(
      await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer(),
    );
    const size = spectrumSize + mixWave.length;
    if (bytes.length !== size * allLayers.length) throw Error('Incomplete layer analysis');
    mixData = allLayers.map((_, i) => {
      const data = bytes.subarray(i * size, (i + 1) * size);
      for (let j = config.spectrum.bins; j < spectrumSize; j++)
        data[j] += data[j - config.spectrum.bins];
      return data;
    });
    computedMask = -1;
    lastTrack = -1;
    redraw();
  } catch (e) {
    console.warn(e);
  } finally {
    loadingMix = false;
  }
}
function customVisual() {
  return mixMask !== DEFAULT_MIX && (mixData || !mixMask);
}
function mixAnalysis() {
  if (computedMask === mixMask) return;
  computedMask = mixMask;
  const layers = mixData?.filter((_, i) => enabled(i)) || [];
  mixPixels.fill(0);
  mixWave.fill(0);
  if (!layers.length) return;
  if (layers.length === 1) mixPixels.set(layers[0].subarray(0, spectrumSize));
  else {
    // Sum only within each time-frequency cell. Zero is the meter floor.
    const gain = 2550 / -config.spectrum.floor;
    for (let i = 0; i < spectrumSize; i++) {
      let power = 0;
      for (let k = 0; k < layers.length; k++) power += toPower[layers[k][i]];
      if (power) mixPixels[i] = Math.min(255, Math.round(255 + gain * Math.log10(power)));
    }
  }
  for (let i = 0; i < mixWave.length; i++) {
    let sum = 0;
    for (const layer of layers) sum += layer[spectrumSize + i] ** 2;
    mixWave[i] = Math.min(255, 255 * (Math.sqrt(sum) / 255) ** 1.18);
  }
}
const codeLayers = $('codeLayers'),
  fps = config.activity.fps;
const formatHz = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
// One source of truth for the numbered listings.
const engineSource = "// Whiplash \u00b7 stacked instruments \u00b7 126 BPM \u00b7 44.1 kHz\n// Evaluate the whole file beside notes.tsv and partials.tsv to render Whiplash.wav.\n// For all sixteen stereo pairs, use sclang -D Whiplash.scd compile.\n(\nvar folder = PathName(thisProcess.nowExecutingPath).pathOnly;\nvar options = thisProcess.argv ? #[];\nvar compile = options.includesEqual(\"compile\");\n// Adjacent bus pairs follow the mixer order.\nvar parts = #[kick, bass, brass, lead, clap, hat, snare, sweep, shaker,\n    horn, pluck, stab, pad, subdrop, whistle, bell];\nvar voiceBody, shapeNote, strikes, addStrike;\nvar banks, addBank;\nvar defs, events = List.new, score, addNote;\nvar tempo = 126, origin = 0.75, duration = 183.28;\nvar voicing, windStack, roomReturn, windPressure, kitTone, bowSection, fxStage;\n\n// Let the sustained layer keep the upper edge and room reflections.\n// The phase-locked oscillators take over part of the body on the same bus.\nvoiceBody = { |pair|\n    var depth = \\resonance.ir(0);\n    var warm = LPZ1.ar(OnePole.ar(pair, 0.72));\n    pair - (warm * depth)\n};\n\n// A patch specifies the frequencies of its parallel bandpass filters and\n// the envelope positions in milliseconds. Values in the score are relative\n// linear gains. Absent values leave the original gesture unchanged.\nshapeNote = { |pair, dur, touch, space, tone, freqs|\n    var contour = { |prefix, times|\n        var levels = times.collect { |ms| (prefix ++ ms).asSymbol.ir(0) };\n        EnvGen.ar(Env([levels.first] ++ levels, times.differentiate, \\lin), timeScale: 0.001)\n    };\n    var pressure = contour.(\"touch\", touch);\n    var spread = contour.(\"space\", space);\n    var difference = (pair[0] - pair[1]) * 0.5;\n    var color = Mix(freqs.collect { |freq|\n        var rq = case\n            { freq < 170 } { 0.485 }\n            { freq < 5100 } { 0.44 }\n            { freq < 12000 } { 0.26 }\n            { true } { 0.18 };\n        var amount = contour.(\"bell\" ++ freq ++ \"_\", tone);\n        BPF.ar(pair, freq, rq) * amount\n    });\n    var damp = (Line.ar(dur, 0, dur) * (44100 / 320)).clip(0, 1);\n    (pair * (1 + pressure)) + ([difference, difference.neg] * spread) + (color * damp)\n};\n\n// Broad bell filters set each patch's final color. Pairs are Hz and dB.\nvoicing = { |pair, bands|\n    bands.inject(pair, { |signal, band|\n        var bandwidth = if(band[0] > 175, { 0.57 }, { 0.43 });\n        BPeakEQ.ar(signal, band[0], bandwidth, band[1])\n    })\n};\n\n// The low pedal stays open under the next stab. The upper register has\n// a shorter valve stroke and a brighter bell. The hook uses a wider pair.\nwindStack = { |freq, dur, start, turn, rotation, colour, spread, lift, length, horn, accent|\n    var key = if(horn, { 0 }, { freq < 68 });\n    var high = 1 - key;\n    var time = Line.ar(0, dur, dur, doneAction: 2);\n    var fade = ((dur - time) / 0.064).clip(0, 1);\n    var env = { |levels, times| EnvGen.ar(Env(levels, times, \\sine), timeScale: length) };\n    var scoop = if(horn, { 0.18 }, { 0.64 + (0.74 * key) });\n    var lag = env.([-1, -0.73, 0.16, 0, 0], [0.013, 0.046, 0.056, 0.16]) * scoop;\n    var push = env.([-2.8, 5.7, 0.45, -1.4, 0], [0.029, 0.031, 0.019, 0.041]) * scoop;\n    var brassHz = freq + push;\n    var swell = if(horn, { env.([0.42, 0.75, 1.22, 1.93, 1], [0.024, 0.084, 0.091, 0.122]) }, { env.([0.11, 0.26, 0.86, 1.28, 1], [0.023, 0.047, 0.116, 0.088]) });\n    var sustain = env.([0, 0, 0.88, 1, 0.78, 0.16, 0],\n        [0.001, 0.024, 0.045, 0.041 + (key * 0.116), 0.11 + (key * 0.178), 0.13]);\n    var opening = env.([0, 0.35, 0.78, 1, 0.65, 0.24, 0.047, 0],\n        [0.007, 0.02, 0.03, 0.039, 0.045, 0.048, 0.105]);\n    var bloom = env.([0, 0.4, 1, 0.78, 0.39, 0.1, 0], [0.01, 0.02, 0.041, 0.053, 0.047, 0.071]);\n    var air = env.([0, 0.35, 0.65, 1, 0.44, 0.24, 0.19, 0.08, 0],\n        [0.008, 0.019, 0.028, 0.026, 0.033, 0.052, 0.092, 0.175]);\n    var chiff = env.([0, 0, 0.71, 1, 0.66, 0.19, 0], [0.001, 0.01, 0.039, 0.03, 0.052, 0.115]);\n    var valve = 0.003;\n    var step = env.([0.92, 1.13, 0.94, 1, 1], [0.034, 0.042, 0.088, 0.18]);\n    var pressure = ((time - (key * 0.006)) / valve).clip(0, 1) * step * fade;\n    var fan = if(horn, { 0.019 }, { 0.008 + (high * 0.005) });\n    var drift = SinOsc.kr(1.53, 0, 0.0016);\n    var unison = { |offsets, phases, ratio|\n        var blades = offsets.collect { |offset, i|\n            var detune = offset * fan * spread;\n            var pan = offset * 0.88;\n            var hz = brassHz * ratio * (1 + detune + (offset * drift));\n            var ramp = LFSaw.ar(hz, phases[i] + (rotation * ratio));\n            // Round the reset over a few samples to keep the bell clean.\n            var saw = ramp * ((1 - ramp.abs) * 76).clip(0, 1);\n            [1 + pan, 1 - pan] * saw\n        };\n        Mix(blades) / offsets.size.sqrt\n    };\n    // Core, octave and a soft triangle under the reed.\n    var base = SinOsc.ar(freq, start + lag);\n    var flute = SinOsc.ar(freq * 2, turn + (lag * (1.73 - key)));\n    var fundamental = (base + (LFTri.ar(freq, start / pi) * 0.09)) * sustain\n        * (1 + (high * (bloom - 0.5) * 0.32));\n    var lean = SinOsc.ar(freq * 1.004, start + lag + 1.2) * sustain * [0.43, -0.43] * swell;\n    var third = SinOsc.ar(freq * 3, turn + lag + 0.59);\n    var octave = ((flute * 0.93) + (third * key * 0.32) + (SinOsc.ar(freq * 2.007, turn - 1.15 + lag) * [0.44, -0.44]))\n        * env.([0, 1, 0.75, 0.16, 0], [0.039, 0.055, 0.107 + (0.093 * key), 0.124]);\n    var saw = unison.([-1, -0.63, -0.27, 0, 0.24, 0.61, 1],\n        [0.19, -0.78, 0.71, -0.13, 0.48, -0.35, 0.85], 1);\n    var shine = unison.([-0.92, -0.36, 0, 0.44, 1], [-0.7, 0.04, 0.63, -0.29, 0.47], 2);\n    var pulse = LFSaw.ar(brassHz * [1.002, 0.996], [-0.68, -0.44]);\n    var gate = (((0.28 + (chiff * 0.13)) - (pulse + 0.69).abs) * 57).tanh * 0.5 + 0.18;\n    var growl = SinOsc.ar(freq * 0.982, 0.42, 0.82) * chiff;\n    var reed = SinOsc.ar(brassHz * 3, (rotation * 3pi) + growl + 1.08);\n    var neck = BPF.ar(saw + (gate * 0.57), 223 + (opening * 92), 0.62) + (reed * 0.202 * high);\n    var body = HPF.ar(neck, 171) * ((opening * key) + (bloom * high) + (0.15 * sustain));\n    var tone = BPF.ar(saw + (shine * 0.36) + (gate * 0.24), 304 + (chiff * 216), 0.46) * opening;\n    var throat = BPF.ar((shine * 0.36) + saw + (gate * 0.35), 529 + (chiff * 419), 0.41) * opening;\n    var cutoff = (930 + (opening * 790) + (accent * 1020)) * colour;\n    var flare = BHiPass4.ar(saw + (shine * 0.52), 1250, 0.78);\n    var lip = SinOsc.ar(freq * 6, SinOsc.ar(freq, 0.3, 3.5) * chiff);\n    var bite = BLowPass4.ar(flare, cutoff.clip(510, 6900), 0.75) * air;\n    var edge = BPF.ar(flare, 1570 + (chiff * 814), 0.53) * air;\n    var spit = HPF.ar(lip * 0.14 + (gate * 0.38) + saw, 3480);\n    var click = env.([0, 0.83, 1, 0.27, 0], [0.007, 0.017, 0.029, 0.082]);\n    var snap = BPF.ar(spit, 3010, 0.69) * ((key * click) + (high * air));\n    // The late pair narrows as the key returns. The slap lasts across notes.\n    var tail = env.([0, 0.2, 0.63, 1, 0.8, 0.33, 0.08, 0], [0.07, 0.094, 0.188, 0.122, 0.155, 0.212, 0.23]);\n    var glow = BLowPass4.ar(HPF.ar(saw + gate + (shine * 0.45), 246), 1180 + (lift * 670), 0.81);\n    var reflection = CombN.ar(glow * opening, 0.09, [0.062, 0.079], 0.64);\n    var halo = FreeVerb2.ar(glow[0] * opening, glow[1] * opening, 1, 0.72, 0.53);\n    var walls = (glow * 0.009) + (reflection * 0.24) + (halo * 3.08);\n    var early = DelayC.ar(shine + saw, 0.025, [0.013, 0.018] + SinOsc.kr([0.89, 1.31], 0, 0.002));\n    var chorus = BLowPass4.ar(HPF.ar(early, 314), 2050, 0.83) * 0.18;\n    var hall = ((walls * tail) + (chorus * opening)) * (1 + (lift * 1.6));\n    var tube = [fundamental + lean, octave, body, tone, throat, bite, edge, snap, hall];\n    var lipCut = if(horn, { 1740 }, { 4020 + (accent * 1060) });\n    tube.collect { |pair, i|\n        var result = if(i < 2, { pair }, {\n            var clean = BLowPass4.ar(pair, lipCut, 0.72);\n            var mid = (clean[0] + clean[1]) * 0.5;\n            mid + ((clean - mid) * swell)\n        });\n        result * pressure\n    }\n};\n\n// A separate room return can keep ringing after the valves have closed.\nroomReturn = { |freq, dur, seed, width|\n    var rng = RandID.ir(\\stream.ir(0)), init = RandSeed.ir(1, seed);\n    var breath = { WhiteNoise.ar } ! 2;\n    var body = BHiPass4.ar(breath, freq * 11.3, 0.8);\n    var air = BLowPass4.ar(body, freq * 20, 0.71);\n    var walls = (BPF.ar(body, freq * 12.3, 0.042) * 1.4)\n        + (BPF.ar(body, freq * 14.34, 0.051) * 0.83)\n        + (BPF.ar(body, freq * 15.75, 0.04) * 0.92);\n    var field = air + BLowPass4.ar(walls, 3300, 0.7);\n    var contour = EnvGen.kr(Env([0, 0, 0.82, 1, 0.62, 0.42, 0.26, 0.14, 0],\n        [0.028, 0.045, 0.068, 0.24, 0.262, 0.192, 0.078, 0.087] * dur, \\sine), doneAction: 2);\n    var mid = field[0], side = field[1] * width;\n    [mid + side, mid - side] * contour\n};\n\n// Four breath stages in dB. Width follows the close and room microphones.\nwindPressure = { |pair, width, tongue, chest, hold, release, direct, bloom|\n    var gain = EnvGen.kr(Env([tongue, tongue, chest, hold, release],\n        [0.019, 0.066, 0.092, 0.147], \\sine));\n    var space = EnvGen.kr(Env([direct, direct, bloom], [0.063, 0.126], \\sine));\n    var mid = (pair[0] + pair[1]) * 0.5;\n    (mid + ((pair - mid) * width * space.dbamp)) * gain.dbamp\n};\n\nkitTone = { |pair, tone, style, color, width|\n    var hz = [510, 865, 1260, 1800, 2600, 3710, 5180, 7200, 9700, 12300, 15300];\n    var shape = tone.flop.collect { |g| Select.kr(style, g) };\n    var signal = hz.inject(pair, { |input, f, i|\n        BPeakEQ.ar(input, f, 0.51, shape[i])\n    });\n    var center = (signal[0] + signal[1]) * 0.5;\n    BHiShelf.ar(center + ((signal - center) * width), 4850, 0.84, color)\n};\n\n// The bow and the section swell share the same pitches. A bow stroke\n// restarts every dotted eighth. The sustained layer continues across it.\nbowSection = { |time, freq, players, pressure|\n    var speed = freq / 246.94165;\n    var start = (1 - speed) * 0.0093;\n    var u = (speed * time) + start;\n    var vibrato = u * (5.6 * 2pi);\n    var wobble = vibrato.sin, sway = vibrato.cos;\n    var gate = ((time - 0.003) / 0.008).clip(0, 1) * ((0.35714 - time) / 0.036).clip(0, 1);\n    var arc = 0.235 + (0.765 * ((0.253 - u) / 0.046).clip(0, 1));\n    var chorus = Mix(players.collect { |part|\n        var pitch = part[0] + (part[1] * (u - 0.23));\n        var angle = (pitch * u * 2pi) + (part[2] * wobble) + (part[3] * sway);\n        var weight = (part[4] * (u - 0.125)) + (part[5] * wobble) + (part[6] * sway);\n        var strings = (angle + part[7..8]).cos * part[9..10];\n        strings * weight.exp\n    });\n    chorus * gate * arc * (1 + ((time * -27).exp * pressure))\n};\n\n// One tone and pressure profile per articulation. Broad controls allow\n// changes to body, throat and air independently for each phrase.\nfxStage = { |mono, side, gate, dur, bands, tone, pressure, mode|\n    var u = Line.kr(0, 1, dur);\n    var choose = { |a| a.flop.collect { |column| Select.kr(mode, column) } };\n    var gains = choose.(tone);\n    var levels = choose.(pressure);\n    var shape = EnvGen.kr(Env(levels, dur / (levels.size - 1)));\n    var change = (2 * u) - 1;\n    var bend = change.squared.neg + 1;\n    var launch = (1 - u).pow(9);\n    var push = shape + (\\motion.ir(0) * change) + (\\bloom.ir(0) * bend)\n        + (\\onset.ir(0) * launch);\n    // Initial reflections give way to a broader field.\n    var width = ((\\opening.ir(0) * change) + (\\depth.ir(0) * (1 - u).pow(15))).dbamp;\n    var gloss = \\shine.ir(0) * change;\n    var trim = [\\weight.ir(0), \\throat.ir(0), \\airGain.ir(0)];\n    var pair = [mono, side * width];\n    var peak, knee;\n    bands.do { |hz, i|\n        var index = (3 * i / bands.size).floor.asInteger;\n        var shelf = gloss * ((i / (bands.size - 1)) - 0.5);\n        pair = BPeakEQ.ar(pair, hz, 0.53, gains[i] + trim[index] + shelf)\n    };\n    pair = [pair[0] + pair[1], pair[0] - pair[1]] * (gate * push.dbamp);\n    peak = LagUD.ar(pair[0].abs.max(pair[1].abs), 0, 0.014);\n    knee = (peak * \\sensitivity.ir(1) - 0.64).clip(0, 0.36);\n    pair * (1 + (knee * \\accent.ir(0)))\n};\n\ndefs = [\nSynthDef(\\kick, { |out=0, amp=1, dur=0.246, freq=32.74, impact=0, punch=0, chest=0,\n    tail=0, tilt=0, bend=0, spread=0, drift=0|\n    var stackOut;\n    // A falling sine drives the skin, the shell and a short beater chirp.\n    var t = Line.ar(0, 246, dur, doneAction: 2);\n    var ramp = { |a, b| var x = ((t - a) / (b - a)).clip(0, 1); x.squared * (3 - (2 * x)) };\n    var pulse = { |peak, width| (((t - peak) / width).squared.neg).exp };\n    var relax = { |tau| ((20 - t) / tau).exp };\n    var phase = (0.76125 + (freq * t * 0.001) - (0.09627 * relax.(2.33274))\n        - (1.17025 * relax.(9.29634)) - (5.80801 * relax.(75.7485))) * 2pi;\n    var tap = ramp.(10.6, 15.1) * ramp.(24.8, 19.3);\n    var level = ramp.(15, 37) * (0.353 + (pulse.(46, 24) * 0.189));\n    var gate = ramp.(10.2, 11.6) * ramp.(246, 206);\n    var knock = ((phase * 2 + 0.39).cos * 0.136) + ((phase * 3).sin * 0.052);\n    var skin = ((phase.cos + (tap * knock)) * 0.95).tanh / 0.95.tanh;\n    var body = skin * ((level * 1.257333) + (tap * 0.09142295)) * ramp.(246, 191).pow(0.77);\n\n    // The first three harmonics flex at different points in the strike.\n    // Rows give center, width in ms and in-phase / quadrature pressure.\n    var modes = [1, 2, 3].collect { |ratio| var x = phase * ratio; [x.cos, x.sin] }.flat;\n    var flex = Mix([\n        [14.0, 3.0, 0.1225843, 0.009442191, 0.005261635, -0.00232764, -0.002092103, 0.002881828],\n        [18.0, 4.0, 0.2579889, -0.0314723, -0.03467956, -0.03277872, 0.00190906, -0.01081662],\n        [24.0, 6.0, 0.0238157, 0.05192855, 0.02297934, 0.04772999, -0.02425961, -0.03131695],\n        [34.0, 9.0, -0.1256801, 0.0112197, -0.02164295, -0.009519677, 0.01901024, 0.007666898],\n        [55.0, 20.0, -0.1482085, 0.02228068, -0.001572105, 0.01001921],\n        [110.0, 50.0, -0.09805695, -0.01174235, 0.03267642, -0.01215078],\n        [190.0, 39.0, -0.1219678, -0.005308258],\n        [220.0, 19.0, -0.04482472, 0.007595037]\n    ].collect { |row|\n        pulse.(row[0], row[1]) * Mix(row.drop(2).collect { |gain, i| gain * modes[i] })\n    });\n\n    // Beater and shell resonances. Position, damping, Hz, sweep, level, phase.\n    var contacts = [\n        [12.32874, 1.641173, 1295.027, -273.2604, 0.1142805, -1.636339],\n        [13.00997, 2.942598, 2670.903, -7.833794, 0.01066031, -2.674499],\n        [14.45127, 2.6, 192.8872, 75.54579, 0.01982865, -2.516954],\n        [15.10567, 2.6, 1015.095, -102.7764, 0.06701846, 2.387487],\n        [17.39495, 3.388642, 1498.47, -24.20137, 0.01187799, -3.093081],\n        [20.74114, 1.939089, 4364.872, -20.97835, 0.009318367, -0.1206299],\n        [21.11573, 4.391627, 1033.057, 18.94078, 0.01650174, -2.526459],\n        [21.71843, 0.8910707, 40.0, 15.3529, 0.07166302, 1.18704],\n        [21.91207, 2.6, 649.0309, 116.1912, 0.04187105, 1.721505],\n        [32.67935, 10.6, 475.2874, 10.99937, 0.02774034, -0.3317196],\n        [35.69082, 16.40462, 774.5006, -0.1293755, 0.005856301, -0.5299853],\n        [38.32913, 0.7322267, 40.0, -9.833452, 0.2180311, -2.997952],\n        [40.73881, 0.65, 67.63447, -237.6027, 0.09173552, 0.5931405],\n        [43.07648, 1.062558, 40.0, 19.02924, 0.11068, -0.3699442],\n        [48.19756, 29.88245, 52.51656, -0.2909609, 0.01867134, -2.892432],\n        [53.69831, 6.491935, 168.6896, 3.249075, 0.01360905, 3.072452],\n        [79.80762, 64.63433, 114.6319, 0.0771287, 0.007774855, 1.990162],\n        [101.7889, 34.79848, 78.62771, -0.130787, 0.007654094, -1.324276],\n        [145.8974, 44.0, 88.48105, -0.1975273, 0.02698381, 0.8202734],\n        [168.8447, 39.50525, 49.21631, -1.173808, 0.01475991, 2.847599],\n        [201.5862, 100.0, 119.4159, -0.2378103, 0.02090605, -3.049753],\n        [251.0, 25.0, 70.96621, -0.07152502, 0.06435844, 1.470405]\n    ];\n    var rim = Mix(contacts.collect { |mode|\n        var age = t - mode[0];\n        var angle = age * (mode[2] + (mode[3] * age)) * (freq / 32.74) * 0.002pi;\n        pulse.(mode[0], mode[1]) * mode[4] * (angle + mode[5]).cos\n    });\n    var center = body + ((flex + rim) * gate);\n    var quadrature = phase.sin * gate * 0.25;\n    var weight = 1 + (pulse.(16, 6) * impact) + (pulse.(38, 14) * punch)\n        + (pulse.(97, 42) * chest) + (ramp.(96, 203) * tail);\n    // The felt softens the first contact before the shell blooms.\n    var contact = (phase.sin * pulse.(14.8, 2.6) * 0.036486)\n        + (center * pulse.(14.8, 2.6) * -0.232281)\n        + ((2 * phase).cos * pulse.(115, 27) * -0.019031)\n        + (center * pulse.(33, 11) * 0.093766)\n        + (phase.cos * pulse.(17.5, 3) * 0.044967)\n        + (phase.sin * pulse.(58, 21) * -0.017851)\n        + (phase.sin * pulse.(21, 3) * 0.044442)\n        + ((2 * phase).sin * pulse.(115, 27) * 0.014273)\n        + ((2 * phase).cos * pulse.(86, 31) * -0.019038)\n        + ((2 * phase).cos * pulse.(145, 30) * -0.014176)\n        + (quadrature * pulse.(12.8, 2.1) * 0.151318)\n        + (quadrature * pulse.(11, 1.35) * -0.12322);\n    // A brief pair of shell overtones follows the beater pitch.\n    var snap = gate * ((pulse.(12.8, 1.36) * (phase * 3).cos * 0.016)\n        + (pulse.(13.8, 1.48) * (phase * 2).sin * 0.028));\n    var mid = snap + contact + (center * weight) + (quadrature * (tilt + (ramp.(130, 211) * bend)));\n    // The rim spreads quickly, leaving the sub centered.\n    var image = (mid * 0.38) + (HPF.ar(mid, 235) * 2.4);\n    var side = image * (spread + ((drift - spread) * ramp.(33, 58)));\n    stackOut = voicing.([mid + side, mid - side] * amp,\n        [[128, -0.89], [294, -0.169], [575, 0.277], [985, 0.101], [1950, 2.058], [3090, 4.495], [4930, 2.54]]);\n    OffsetOut.ar(out, voiceBody.(shapeNote.(stackOut, dur,\n        [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92, 95, 98, 101, 104, 107, 110, 113, 116, 119, 122, 125, 128, 131, 134, 137, 141, 146, 151, 156, 161, 166, 171, 176, 181, 186, 191, 196, 201, 206, 211, 216],\n        [12, 57, 102, 147, 192, 237],\n        [22, 97, 194, 244],\n        [36, 68, 129, 211, 319, 512, 815, 1340, 2060, 3350, 5360])));\n}),\nSynthDef(\\bass, { |out=2, amp=1, dur=0.24, freq=38.37, kind=0, phase=0,\n    scoop=0, drift=0, sub=1, hit=1, air=1, prior=0, link=0, release=0, width=0|\n    var stackOut;\n    // Articulations: pumped, open, bite, swell, tied, ghost, muted release.\n    var pick = { |values| Select.kr(kind.clip(0, 5), values) };\n    var ramp = { |x, a, b| var u = ((x - a) / (b - a)).clip(0, 1); u.squared * (3 - (2 * u)) };\n    var bell = { |x, peak, width| (((x - peak) / width).squared.neg).exp };\n    var t = Line.ar(0, dur * SampleRate.ir, dur, doneAction: 2) * SampleDur.ir;\n    // The final key-up leaves a quiet fundamental and a second mode.\n    var ring = \\ringTime.ir(0);\n    // A low string carries a slur across two adjacent keys.\n    var slur = \\slur.ir(0);\n    var left = dur - ring - slur - t;\n    var joinTime = t - 0.295;\n    var pressureLink = ramp.(joinTime, -0.020, -0.009) * ramp.(joinTime.neg, -0.031, -0.019);\n    var slurTone = ((joinTime * 2pi * \\carryHz.ir(51)) + \\carryPhase.ir(0)).sin\n        * \\carryGain.ir(0) * pressureLink;\n    var afterRing = (SinOsc.ar(freq * 0.949) + (SinOsc.ar(freq * 1.023, 0.5) * 0.63))\n        * (ring > 0) * (amp * 0.0135) * ramp.(t, 0.025, 0.076)\n        * ((t - 0.1).max(0) * -5.7).exp * ramp.(dur - t, 0, 0.04);\n    var raised = (kind - 1).clip(0, 1);\n    var octave = raised + 1;\n    var muted = (kind - 5).clip(0, 1);\n    var bend = (scoop * bell.(t, 0.024, 0.019)) + (drift * 16 * (t * left / (dur - slur).squared).squared)\n        + (release * bell.(left, 0.043, 0.033));\n    var theta = (phase + (freq * t) + bend) * 2pi;\n    var lag = (ramp.(t, 0.077, 0.033) * (raised - 1) * 0.62) + pick.([0, 0, 0, -0.82, 0, 0.32]);\n    var low = theta + lag;\n    var body = theta * octave;\n    var slide = bell.(t, 0.015, 0.015) * raised * 0.48;\n    var first = (theta * 2) - ((t - 0.08) * 3.8 * raised) - slide;\n    var rotate = (((t - 0.079) * -1.42) - (bell.(t, 0.024, 0.017) * 0.57)) * (1 - raised);\n    var second = (theta * 4) + rotate + ((t - 0.08) * pick.([0, 0, 2.4, 0.7, 0.7, -2.8])) - slide;\n    var third = (theta * 3) - ((t - 0.1) * 4);\n    var shift = ((t - 0.08) * pick.([-0.6, -1.24, -2.80, -3.70, -4.96, 0.38]))\n        + (((t * -10).exp - 0.45) * pick.([-0.18, -0.4, -0.93, -1.24, -1.29, 0.12]));\n    var edge = body + shift;\n    var fifth = (body * 5) + (shift * 5 * raised) + rotate;\n    var position = edge + pick.([-1.95, -1.90, 2.822, 3.149, 3.049, 0.989])\n        + ((t - 0.06) * pick.([-0.33, 0.261, 0.367, 0.551, 0.175, -0.535]));\n    var previous = ((prior + (t * 38.38)) * 2pi) + (ramp.(t, 0.016, 0.032) * 0.53);\n\n    // Separate envelopes let the sub recover as the kick decays.\n    var swell = ramp.(t, 0, pick.([0.123, 0.095, 0.114, 0.114, 0.114, 0.145]))\n        * ramp.(left, 0, pick.([0.013, 0.061, 0.026, 0.026, 0.026, 0.026])) * (t * -0.25).exp;\n    var open = ramp.(t, 0, pick.([0.086, 0.019, 0.017, 0.017, 0.017, 0.086]))\n        * ramp.(t, 0, 0.0086) * ramp.(left, 0, 0.031) * (t * -1.33).exp\n        * ramp.(left, pick.([0.028, 0.028, 0.037, 0.037, 0.037, -1]),\n            pick.([0.063, 0.063, 0.057, 0.057, 0.057, 0]));\n    var head = ramp.(t, 0, 0.008) * ramp.(left, 0, 0.011);\n    var strike = head * bell.(t, 0.024, 0.017);\n    var weight = head * bell.(t, 0.053, 0.024);\n    var lift = head * bell.(left, 0.048, 0.018);\n    var thud = head * bell.(t, 0.013, 0.005);\n    var pluck = ramp.(t, 0, 0.016) * ramp.(t, 0.074, 0.029);\n    var cut = 153 + (pick.([854, 2260, 2280, 2280, 2280, 600]) * (t * ((1.9 * raised) - 13.7)).exp);\n    var filter = { |h| (1 + (freq * h / cut).squared.squared.squared).sqrt.reciprocal };\n\n    // The high end is one band of a discrete summation oscillator.\n    var slope = pick.([4.47, 3.88, 2.675, 2.85, 2.63, 3.63]);\n    var r = (1.01 * cut / (cut + (slope * freq * octave))).min(0.97);\n    var buzz = open * filter.(6 * octave) / (1 + r.squared - (r * 2 * position.cos));\n    var buzzX = (6 * position).cos - (r * (5 * position).cos);\n    var buzzY = (6 * position).sin - (r * (5 * position).sin);\n    // In-phase and quadrature gains on each oscillator, selected by articulation.\n    var tone = { |angle, x, y| (angle.cos * pick.(x)) + (angle.sin * pick.(y)) };\n    var fundamental = (swell * tone.(low, [0.265673, 0.306141, 0.105461, 0.095955, 0.098408, 0.078201], [-0.016268, -0.009015, 0.0, 0.010588, 0.0, 0.0]));\n    var attack = (strike * tone.(low, [-0.015755, -0.088917, -0.020128, 0.01156, 0.033007, -0.010367], [0.0, 0.09384, 0.0, 0.0, 0.0, -0.02205]))\n        + (weight * tone.(low, [0.036954, 0.041657, 0.018002, -0.011866, 0.027515, -0.035298], [-0.015506, 0.0, 0.0, -0.019526, 0.0, 0.0]))\n        + (lift * tone.(low, [0.055663, 0.017506, -0.016551, 0.0, 0.0, 0.016322], [0.0, -0.038722, 0.0, 0.010223, 0.0, 0.0]))\n        + (strike * tone.(first, [0.0, 0.0, 0.0, -0.061706, 0.0, 0.0], [-0.011956, 0.046679, 0.025775, 0.013903, 0.06786, 0.0]))\n        + (lift * tone.(first, [0.038119, -0.014936, 0.040567, 0.022123, 0.039376, -0.014488], [0.040771, -0.012564, 0.0, 0.123814, 0.0, -0.011248]))\n        + (strike * tone.(second, [0.0, -0.043231, 0.023535, -0.01884, 0.0, 0.0], [0.0, 0.021819, 0.0, 0.014311, 0.014966, 0.0]))\n        + (strike * tone.(third, [0.0, 0.055534, 0.016323, 0.0, -0.013132, 0.0], [0.0, -0.045277, 0.0, -0.016212, 0.0, 0.0]))\n        + (thud * tone.(first, [0.0, -0.091015, 0.321621, 0.181661, 0.015138, 0.0], [0.0, -0.141305, -0.101385, -0.144995, -0.100482, 0.0]))\n        + (thud * tone.(low, [0.017288, 0.107807, 0.0, -0.020689, 0.046404, 0.0], [0.0, -0.10362, -0.030334, 0.0, 0.0, 0.011848]))\n        + (thud * tone.(second, [0.0, 0.02934, 0.109271, 0.018018, 0.0, 0.0], [0.012426, -0.147286, -0.026585, -0.013759, 0.011431, 0.0]))\n        + (strike * tone.(theta * 5, [0.0, 0.0, 0.0, 0.0, 0.0, 0.0], [0.0, -0.037824, 0.0, 0.0, 0.0, 0.0]))\n        + (head * bell.(t, 0.006, 0.003) * tone.(first, [0.0, 0.0, 0.01909, 0.080927, 0.092863, 0.0], [0.0, -0.012886, -0.020814, 0.033866, -0.117602, 0.0]));\n    var core = (open * filter.(2) * tone.(first, [0.025402, 0.036983, -0.287033, -0.248283, -0.254784, 0.065176], [0.091975, 0.123951, 0.021375, 0.043857, 0.039979, -0.188659]))\n        + (open * filter.(4) * tone.(second, [0.010066, -0.021981, -0.148028, -0.097668, -0.114685, 0.073254], [0.082606, 0.113179, 0.0, 0.043126, 0.038459, 0.033223]))\n        + (open * tone.(third, [0.009308, 0.021226, -0.012297, -0.012517, 0.0, 0.0], [-0.039846, -0.052857, 0.0, 0.012497, 0.0, 0.0]))\n        + (weight * tone.(first, [-0.01962, -0.011264, 0.026118, 0.03963, 0.0, 0.028761], [0.017457, 0.010883, -0.011933, -0.041573, -0.012003, 0.037412]));\n    var spark = (open * filter.(3 * octave) * tone.(edge * 3, [0.0, 0.0, 0.063111, 0.059034, 0.066758, 0.048809], [0.0, 0.0, 0.066874, 0.0, 0.014204, 0.017312]))\n        + (open * filter.(4 * octave) * tone.(edge * 4, [0.0, 0.0, 0.0, -0.031615, -0.024271, 0.025034], [0.0, 0.0, -0.045934, 0.0, -0.02809, -0.012658]))\n        + (open * filter.(5 * octave) * tone.(fifth, [0.0, 0.027234, 0.0, 0.01502, 0.014392, 0.0], [-0.038841, -0.045824, 0.019797, 0.0, 0.0, -0.016485]))\n        + (buzz * ((buzzX * pick.([0.0, -0.032735, -0.04522, -0.040253, -0.03802, -0.044367])) + (buzzY * pick.([0.025827, 0.017156, 0.0, 0.0, -0.011947, -0.021902]))))\n        + (thud * tone.(edge * 3, [0.0, 0.078466, -0.052263, 0.015663, 0.057855, 0.0], [0.0, 0.084758, -0.038573, -0.011369, 0.0, 0.0]));\n    var carry = (pluck * tone.(previous, [0.0, 0.0, 0.20288, 0.0, 0.0, 0.0], [0.0, 0.0, -0.032384, 0.0, 0.0, 0.0]));\n    // Finger transient and its short, bright edge. Each pulse is a single\n    // closed-form oscillator. The attack and sustain share a phase reset.\n    var fall = 0.98 / (1 + (2.4 * freq * octave / cut));\n    var dampEdge = 1 / (1 + fall.squared - (fall * 2 * position.cos));\n    var pulse = { |order, x, y|\n        var start = position * order;\n        (tone.(start, x, y) - (fall * tone.(start - position, x, y))) * dampEdge\n    };\n    var near = pick.([9, 14, 8, 8, 8, 8]);\n    var far = pick.([18, 30, 20, 20, 20, 17]);\n    var touch = (open * pulse.(near, [0.0, 0.0, 0.0, 0.0, 0.00384, 0.0], [0.0, 0.0063, 0.0, -0.00227, 0.0, 0.0]))\n        + (strike * pulse.(near, [0.0, 0.00599, -0.00467, -0.01485, -0.01049, 0.0], [0.0, -0.01126, -0.00549, -0.00606, -0.01214, 0.0]))\n        + (strike * pulse.(far, [0.0, 0.0, 0.00723, 0.00985, 0.00398, 0.0], [0.0, 0.00223, 0.00761, 0.00742, 0.01343, 0.0]))\n        + (head * bell.(t, 0.011, 0.005) * tone.(theta * 8, [0.0, 0.01165, -0.01367, 0.00446, 0.00247, 0.0], [0.0, -0.00332, 0.0191, -0.00581, -0.02446, 0.0]))\n        + (open * tone.((theta + shift) * 7, [0.007, 0.01096, 0.0, 0.0, 0.0, -0.00211], [0.00587, 0.0055, -0.00335, -0.00205, 0.0, 0.0]))\n        + (strike * tone.((theta + shift) * 7, [0.0, -0.05653, 0.0, 0.0, 0.00353, 0.0], [0.00575, -0.00393, 0.00595, 0.00415, 0.0, 0.0]));\n    var dry = touch + (fundamental * sub) + (attack * hit) + core + (spark * air) + (carry * link);\n    // A short pick stroke leads into the body. Damping and pressure vary by articulation.\n    var brush = head * bell.(t, 0.006, 0.0036);\n    var knock = head * bell.(t, 0.017, 0.0045);\n    var muteTail = head * bell.(left, 0.010, 0.008);\n    var keyUp = head * bell.(left, 0.018, 0.014);\n    var swellArc = head * bell.(t, 0.107, 0.052);\n    var edgeOff = head * bell.(left, 0.066, 0.019);\n    var damper = head * bell.(left, 0.035, 0.008);\n    var pressure = 1\n        + (brush * pick.([0.037736, -1.066181, -0.187985, -0.815161, -0.350937, -0.050021]))\n        + (pick.([0.004305, 0.051657, -0.265278, -0.001628, -0.17748, 0.006802]))\n        + (knock * pick.([0.338198, 0.090222, 0.814588, 0.814976, 0.176263, 0.167414]))\n        + (swellArc * pick.([-0.069689, -0.066466, 0.192434, 0.122017, 0.244203, -0.068191]))\n        + (thud * pick.([-0.294124, 0.135531, -0.756913, -0.376713, 0.141952, -0.023455]))\n        + (strike * pick.([-0.221458, 0.105058, 0.121131, -0.12923, 0.074456, -0.038082]))\n        + (keyUp * pick.([0.181756, 0.145348, 0.049753, -0.598584, -0.140104, -0.171151]))\n        + (weight * pick.([0.032465, 0.006671, 0.199781, 0.15865, 0.195711, 0.069528]));\n    var recoil = (theta.cos * ((muteTail * pick.([-0.061532, -0.019091, 0.022475, 0.00455, -0.022811, 0.085329]))))\n        + (theta.sin * ((keyUp * pick.([-0.013055, -0.062383, 0.008683, 0.039981, -0.008014, -0.004625]))\n            + (edgeOff * pick.([0.04533, 0.034518, 0.003984, 0.003042, 0.024538, 0.004116]))\n            + (knock * pick.([0.01042, -0.07862, -0.001063, 0.009427, 0.002924, 0.007335]))\n            + (swellArc * pick.([-0.007323, 0.008869, 0.005817, -0.038412, 0.000425, 0.005386]))))\n        + ((theta * 2).sin * ((head * bell.(t, 0.012, 0.006) * ((t - 0.012) / 0.006) * pick.([-0.004842, -0.005257, -0.066205, -0.014328, 0.405013, 0.009305]))\n            + (keyUp * pick.([0.063416, -0.028728, 0.012507, -0.010239, 0.001109, -0.011835]))\n            + (knock * pick.([-0.00208, -0.01848, -0.052228, -0.031312, -0.073378, -0.024603]))))\n        + ((theta * 2).cos * ((brush * pick.([-0.001033, -0.009409, 0.018356, 0.005243, 0.154656, -0.000476]))\n            + (muteTail * pick.([0.021809, 0.004583, 0.017268, 0.005265, 0.025923, 0.06346]))\n            + (keyUp * pick.([0.043746, -0.008468, -0.012002, -0.010084, -0.032267, -0.02586]))))\n        + ((spark * air) * ((pick.([0.128885, -0.083184, -0.074276, -0.298022, -0.216338, -0.039461]))\n            + (strike * pick.([0.247237, 0.144965, 0.168062, 0.3392, 0.378837, 0.343862]))))\n        + (touch * ((pick.([0.174453, 0.397963, 0.266182, 0.469213, 0.159004, 0.028072]))\n            + (strike * pick.([-0.204723, -0.802069, 0.184649, -0.443201, 0.14163, -0.013396]))))\n        + (core * ((pick.([-0.031955, -0.062748, 0.000422, -0.104413, -0.043883, -0.031617]))))\n        + ((fundamental * sub) * ((pick.([-0.00515, -0.025926, 0.060754, 0.0514, 0.074012, 0.026488]))))\n        + ((attack * hit) * ((pick.([-0.261926, -0.174448, 0.019146, -0.119801, -0.150265, 0.023322]))))\n        + ((theta * 4).sin * ((damper * pick.([0.075036, -0.02279, 0.018959, 0.031838, 0.016014, -0.014814]))));\n    var played = (dry * pressure) + recoil;\n    var damp = theta.cos * ramp.(t, 0, 0.012) * ramp.(left, 0, 0.018) * ((t - 0.018).max(0) * -43).exp;\n    // A rounded knee keeps accented notes within the headroom of the mix.\n    var signal = ((played * (1 - muted)) + (damp * muted)) * amp;\n    var clean = signal.clip(-0.405, 0.405);\n    var mid = clean + (((signal - clean) / 0.156).tanh * 0.156);\n    // The brighter oscillators spread slightly wider than the sub.\n    var image = mid + (HPF.ar(mid, 235) * 0.67) + (HPF.ar(mid, 470) * 0.32);\n    var side = image * width;\n    stackOut = voicing.([mid + side, mid - side],\n        [[87, 0.643], [310, 1.365], [662, 0.332], [1250, 1.067], [2120, -2.621], [3020, 4.879], [4610, 6.8]]);\n    OffsetOut.ar(out, voiceBody.(afterRing + slurTone + shapeNote.(stackOut, dur,\n        [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92, 95, 98, 101, 104, 107, 110, 113, 116, 119, 122, 125, 128, 131, 134, 137, 141, 146, 151, 156, 161, 166, 171, 176, 181, 186, 191, 196, 201, 206, 211, 216, 221, 226, 231, 236, 241, 246, 251, 256, 261, 266, 271, 276, 281, 286, 291, 296, 301, 306, 311, 316, 321, 326, 331, 336, 341, 346, 351, 356, 373, 395, 417],\n        [20, 75, 130, 185, 240, 295, 350],\n        [25, 106, 189, 274, 357],\n        [39, 81, 139, 212, 325, 510, 750, 1120, 1460, 2030, 2940, 4460])));\n}),\n\nSynthDef(\\brass, { |out=4, amp=1, dur=1.26, freq=116, start=0, turn=0, rotation=0, colour=1,\n    spread=1, lift=0, length=1, accent=0,\n    core=0.08, octave=0.19, body=0.24, tone=0.22, throat=0.15, bite=0.13,\n    edge=0.07, snap=0.021, hall=0.07, width=1, pedalGain=1, strike=0, closeAt=5,\n    tongue=0, chest=0, hold=0, release=0, direct=0, bloom=0|\n    var stackOut;\n    var stack = windStack.(freq, dur, start, turn, rotation, colour, spread, lift, length, false, accent);\n    var pair = Mix(stack * [core, octave, body, tone, throat, bite, edge, snap, hall]);\n    var voice = windPressure.(pair, width, tongue, chest, hold, release, direct, bloom);\n    // The pedal's first octave lingers under the returning upper notes.\n    var root = 38.89;  // D-sharp pedal across the phrase\n    var low = EnvGen.ar(Env([0, 1, 0.28, 0.14, 0], [0.018, 0.09, 0.224, 0.298], \\sine));\n    var bloomTail = EnvGen.ar(Env([0, 1, 0.51, 0.16, 0], [0.066, 0.157, 0.204, 0.32], \\sine));\n    var pedal = (SinOsc.ar(root, turn) * low * 0.013)\n        + (SinOsc.ar(root * 1.992, start) * bloomTail * 0.009);\n    var sympathetic = (pedal * [0.93, 1.07] * (1 + (lift * 1.16))) * pedalGain;\n    var colored = voicing.((voice * amp) + sympathetic,\n        [[66, 3.681], [115, -2.098], [239, 0.831], [570, -0.937], [832, -0.738], [1240, -0.925], [1780, -1.552], [2620, 0.945], [3720, 0.373], [5230, -0.498]]);\n    // The center opens from the lip oscillators into the moving saws.\n    // The nearly coincident stereo reflections carry through the handoff.\n    var time = Line.ar(0, dur, dur);\n    var head = EnvGen.ar(Env([1, 1, 0], [0.111, 0.032], \\sine)) * (strike > 0);\n    var close = ((closeAt - time) * 70).clip(0, 1);\n    var center = (colored[0] + colored[1]) * 0.5;\n    var bodyCenter = (1 - head) * center * close;\n    stackOut = bodyCenter + (colored - center);\n    OffsetOut.ar(out, voiceBody.(shapeNote.(stackOut, dur,\n        [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92, 95, 98, 101, 104, 107, 110, 113, 116, 119, 122, 125, 128, 131, 134, 137, 141, 146, 151, 156, 161, 166, 171, 176, 181, 186, 191, 196, 201, 206, 211, 216, 221, 226, 231, 236, 241, 246, 251, 256, 261, 266, 271, 276, 281, 286, 291, 296, 301, 306, 311, 316, 321, 326, 331, 336, 341, 346, 351, 356, 361, 366, 371, 376, 381, 386, 391, 396, 401, 406, 411, 416, 421, 426, 431, 436, 441, 446, 451, 456, 461, 466, 471, 488, 510, 532, 564, 619, 674, 729, 784, 839, 894, 949],\n        [12, 54, 96, 138, 180, 222, 264, 306, 348, 390, 432, 474, 516, 558, 600, 642, 684, 726, 768, 810, 852, 894, 936, 978, 1020, 1062, 1104, 1146],\n        [11, 68, 137, 213, 302, 401, 520, 690, 910],\n        [39, 77, 118, 162, 228, 306, 430, 551, 803, 1230, 1920, 2900, 4420])));\n}),\n\n// Twelve tuned resonances per layer. Spectra are relative to the played\n// pitch. A different center time and damping for each partial form the attack.\nSynthDef(\\brassLip, { |out=4, amp=1, dur=0.144, freq=116, closeAt=5|\n    var t = Line.ar(0, dur, dur, doneAction: 2);\n    var modes = \\modes.ir(0 ! 60).clump(5);\n    var lip = Mix(modes.collect { |mode|\n        var distance = ((t * 1000) - mode[0]) / mode[1];\n        var pressure = (distance.squared * -0.5).exp;\n        SinOsc.ar(freq * mode[2], mode[4], mode[3]) * pressure\n    });\n    var at = (t * 900).clip(0, 1);\n    var blend = (at.squared * (3 - (2 * at))) * EnvGen.ar(Env([1, 1, 0], [0.111, 0.032], \\sine));\n    var close = ((closeAt - t) * 70).clip(0, 1);\n    OffsetOut.ar(out, (lip * blend * close * amp) ! 2);\n}),\n\nSynthDef(\\horn, { |out=18, amp=1, dur=1.24, freq=77.78, start=0, turn=0, rotation=0, colour=1,\n    spread=1, lift=0, length=1, accent=0,\n    core=0.08, octave=0.19, body=0.24, tone=0.22, throat=0.15, bite=0.13,\n    edge=0.07, snap=0.021, hall=0.07, width=1,\n    tongue=0, chest=0, hold=0, release=0, direct=0, bloom=0|\n    var stackOut;\n    var stack = windStack.(freq, dur, start, turn, rotation, colour, spread, lift, length, true, accent);\n    var pair = Mix(stack * [core, octave, body, tone, throat, bite, edge, snap, hall]);\n    var voice = windPressure.(pair, width, tongue, chest, hold, release, direct, bloom);\n    stackOut = voicing.(voice * amp,\n        [[91, -2.567], [195, 1.462], [342, -0.903], [485, 0.787], [805, 3.626], [1250, -2.192], [1920, -1.837], [2780, 5.51], [3810, 2.232]]);\n    OffsetOut.ar(out, voiceBody.(shapeNote.(stackOut, dur,\n        [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92, 95, 98, 101, 104, 107, 110, 113, 116, 119, 122, 125, 128, 131, 134, 137, 141, 146, 151, 156, 161, 166, 171, 176, 181, 186, 191, 196, 201, 206, 211, 216, 221, 226, 231, 236, 241, 246, 251, 256, 261, 266, 271, 276, 281, 286, 291, 296, 301, 306, 311, 316, 333, 355, 377],\n        [20, 75, 130, 185, 240, 295, 350, 405, 460, 515, 570, 625, 680, 735, 790],\n        [20, 88, 184, 267, 410, 622, 944],\n        [108, 168, 236, 353, 485, 770, 1230, 1790, 2700, 3550])));\n}),\n\nSynthDef(\\hornRoom, { |out=18, amp=1, dur=8, freq=77.78, seed=1, width=1|\n    OffsetOut.ar(out, roomReturn.(freq, dur, seed, width) * amp);\n}),\n\n// Open metal plates, a damped touch and the short closed pedal.\nSynthDef(\\hat, { |out=10, amp=1, dur=0.26, seed=1, stroke=1, brightness=0,\n    width=1, stick=1, sustain=1, shell=0|\n    var stackOut, stop, dressed, shimmer, midPlate, darkPlate;\n    var rng = RandID.ir(\\stream.ir(0)), init = RandSeed.ir(1, seed);\n    var grain = WhiteNoise.ar + (WhiteNoise.ar * [0.57, -0.57]);\n    var edge = BHiPass4.ar(grain, 4210, 0.7);\n    var sheen = BLowPass4.ar(edge, 12500, 0.68) + BPF.ar(grain, 9190, 0.26, 0.18);\n    var hiss = BHiPass4.ar(BPF.ar(grain, 1810, 0.54) + BPF.ar(grain, 3000, 0.54), 1230, 0.68);\n    var metal = Mix(SinOsc.ar([1425, 1852, 2131, 4502, 6660, 7510, 8490, 10350],\n        [0, 1, 3, 5, 4, 2, 3, 0], [0.014, 0.017, 0.018, 0.016, 0.018, 0.021, 0.022, 0.028]));\n    var tip = EnvGen.ar(Env([0, 0, 1.082, 0.946, 0.431, 0], [0.001, 0.00055, 0.00165, 0.00115, 0.00183]));\n    var tick = EnvGen.ar(Env([0, 1, 0.31, 0.1, 0], [0.0022, 0.0026, 0.015, 0.037]));\n    var ring = EnvGen.ar(Env([0, 1.012, 0.77, 0.55, 0.31, 0.142, 0],\n        [0.0012, 0.0358, 0.141, 0.18, 0.23, 0.412] * dur));\n    var damped = EnvGen.ar(Env([0, 1.011, 1.122, 0.727, 0.33, 0],\n        [0.006, 0.003, 0.009, 0.02, 0.12]));\n    var ghost = EnvGen.ar(Env([0, 0.91, 0.91, 0.45, 0], [0.004, 0.003, 0.011, 0.044]));\n    var disk = Select.ar(stroke, [tick * 1.16, ring, damped * 0.12, ghost * 0.125]);\n    var neck = Select.ar(stroke, [tip * 1.36, ring * 0.4, damped * 0.43, ghost * 0.055]);\n    var tone = (sheen * 0.37 * disk) + ((hiss + (metal * 1.7)) * neck);\n    var cutoff = Select.kr(stroke, [16500, 18900, 4990, 18000]);\n    var drum = BLowPass4.ar(tone, cutoff, 0.69);\n    var dark = BHiShelf.ar(drum, 6800, 0.85, Select.kr(stroke, [0, 0, 9, 0]));\n    var lip = Select.kr(stroke, [-5.3, -9.4, 0, 0]);\n    var plate = BPeakEQ.ar(dark, 17850, 0.122, lip);\n    var rim = BHiPass4.ar(tone, 13800, 0.75) * Select.kr(stroke, [0, 0, 0.045, 0]);\n    var balance = [\n        [-1.299, -2.677, -5.194, 0.995, -0.463, -0.331, 4.463, -0.39, -3.52, -4.13, 6.568],\n        [5.21, 3.29, -6.752, -6.948, -1.776, 0.722, -1.598, -3.316, -3.568, -6.82, 4.157],\n        [-0.308, -2.066, -2.349, 0.049, -1.654, -3.462, -4.016, -4.591, 0.189, 1.075, 0.523],\n        [-0.424, -1.74, -4.61, -3.139, -1.968, -1.57, -1.001, 0.851, -5.405, -4.763, 0.554]\n    ];\n    var post = plate + rim;\n    var sound = kitTone.(post, balance, stroke, brightness, width);\n    var shape = EnvGen.ar(Env([stick, stick, 1, sustain, sustain], [0.004, 0.011, 0.45 * dur, 0.55 * dur]));\n    var signal = BPeakEQ.ar(sound, 1750, 0.72, shell) * amp * shape;\n    var fade = Line.ar(1, 0, dur, doneAction: 2);\n    var lift = EnvGen.ar(Env([1, 0.79, 0.77, 1.16, 1], [0.015, 0.019, 0.031, 0.036]));\n    var pedal = (signal[0] + signal[1]) * 0.5;\n    var widthMove = EnvGen.ar(Env([0.96, 1.42, 1.32, 0.63, 1], [0.016, 0.032, 0.018, 0.053]));\n    var closed = (pedal * lift) + ((signal - pedal) * widthMove);\n    signal = Select.ar(stroke, [closed, signal, signal, signal]);\n    stackOut = voicing.(signal * (fade * 24).min(1) / (1 + ((signal.abs - 0.48).max(0) * 0.74)),\n        [[3850, 0.862], [7600, 0.143], [10800, -0.946], [15400, 1.015]]);\n    dressed = shapeNote.(stackOut, dur,\n        [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92, 95, 98, 101, 104, 107, 110, 113, 116, 119, 122, 125, 128, 131, 134, 137, 141, 146, 151, 156, 161, 166, 171, 176, 181, 186, 191, 196, 201, 206, 211, 216, 221],\n        [20, 75, 130, 185, 240],\n        [18, 87, 186, 255],\n        [1840, 3170, 5210, 6890, 9070, 11950, 15200]);\n    // The pedal closes the center just ahead of a returning valve.\n    // The outer reflections still ring out. Keep the top in the metal.\n    stop = ((0.110 - (dur * (1 - fade))) / 0.009).clip(0, 1);\n    dressed = dressed - (Mix(dressed) * 0.5 * (1 - stop) * \\choke.ir(0));\n    shimmer = (BPF.ar(dressed, 11600, 0.175) * 1.434)\n        + (BPF.ar(dressed, 15500, 0.135) * 0.165);\n    dressed = dressed + (shimmer * Select.kr(stroke, [0, 0, 1, 0]));\n    // The open cymbal gets a common metal excitation. The remaining\n    // noise supplies an independent stereo tail on each strike.\n    midPlate = Mix(dressed) * 0.5;\n    darkPlate = (BLowPass.ar(midPlate, 3850, 1.23) * 0.9025) - (midPlate * 0.85);\n    OffsetOut.ar(out, dressed + (darkPlate * \\shared.ir(0)));\n}),\n\n// Six membranes respond with a quick downward pitch bend.\n// The lower wires are quieter close to the drum than at the side.\nSynthDef(\\snare, { |out=12, amp=1, dur=0.114, seed=1, freq=233.45, tension=1,\n    width=1, wires=1, stick=1, sustain=1, brightness=0|\n    var stackOut;\n    var rng = RandID.ir(\\stream.ir(0)), init = RandSeed.ir(1, seed);\n    var t = Line.ar(0, 1000 * dur, dur, doneAction: 2);\n    var head = Mix([\n        [233.449, 362.6116, 8.794754, -4.659821, 0.348138, 5.961348, 1.608304, 32.58173],\n        [327.1521, 571.2443, 7.181099, 17.02724, 0.123804, 3.573991, 1.350913, 26.43049],\n        [253.6954, -74.85951, 15.89396, -9.350236, 0.06255218, 3.063791, 0.5987485, 24.35442],\n        [455.2729, 1438.449, 5.83971, 12.03339, 0.03154233, 9.251705, 0.155126, 18.25984],\n        [209.1524, 7.63178, 43.44803, -3.891924, 0.03399152, 3.626844, 2.336961, 31.14157],\n        [657.0653, 476.3897, 9.357239, 16.2676, 0.01772168, 4.555197, 0.4914693, 18.23163]\n    ].collect { |mode|\n        var root = mode[0], bend = mode[1], fall = mode[2];\n        var turns = (root * t) - (bend * fall * (t.neg / fall).exp);\n        var age = (t - mode[5]).max(0);\n        var force = (1 - (age.neg / mode[6]).exp) * (age.neg / mode[7]).exp;\n        ((turns * (freq / 233.45) * 0.002pi) + mode[3]).sin * (mode[4] * force)\n    });\n    var centers = [270, 480, 760, 1040, 1480, 2090, 3000, 4150, 5870, 8100, 10900, 14200];\n    var direct = [0, 0, 0.041, 0.13, 0.103, 0.116, 0.098, 0.096, 0.095, 0.077, 0.038, 0.019];\n    var lateral = [0.16, 0.088, 0.057, 0.073, 0.073, 0.072, 0.064, 0.063, 0.065, 0.041, 0.023, 0.014];\n    var noise = Mix(centers.collect { |hz, i|\n        var buzz = { WhiteNoise.ar } ! 2;\n        3.do { buzz = BPF.ar(buzz, hz * tension, 0.475) };\n        buzz * [direct[i], lateral[i]]\n    });\n    var rattle = EnvGen.ar(Env([0, 1.8, 1.42, 1.02, 1.05, 0.72, 0.43, 0],\n        [0.013, 0.021, 0.095, 0.434, 0.218, 0.19, 0.029] * dur));\n    var skin = EnvGen.ar(Env([stick, stick, 1, sustain], [0.004, 0.011, dur * 0.8]));\n    var wireSpread = EnvGen.ar(Env([0.84, 0.92, 1.16, 1.06, 1], [0.009, 0.006, 0.012, 0.024]));\n    var sound = ((noise[0] + (noise[1] * [1, -1] * wireSpread)) * (rattle * wires)) + head;\n    var balance = [\n        [-0.85, 3.314, -1.393, 0.891, 0.694, -0.628, -1.381, 1.762, -0.998, -0.839, -4.07]\n    ];\n    var signal = kitTone.(sound, balance, 0, brightness, width);\n    stackOut = voicing.(signal * amp * skin * ((1000 * dur - t) / 3).min(1),\n        [[549, 0.119], [1420, -0.186], [3540, 0.454], [8200, 0.462]]);\n    OffsetOut.ar(out, voiceBody.(shapeNote.(stackOut, dur,\n        [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92, 95, 98, 101, 104],\n        [20, 75],\n        [13, 69, 105],\n        [231, 353, 511, 881, 1230, 1900, 3250, 4910, 8100, 11350, 15300])));\n}),\n\n// Palm resonances share the same mechanical timing across the kit.\n// Opening the hands emphasizes the top end and sharpens the slap.\nSynthDef(\\clap, { |out=8, amp=1, dur=0.86, seed=1, style=0, room=0.03,\n    brightness=0, width=1, stick=1, sustain=1, snap=1, hall=0, register=77.78|\n    var stackOut, palms;\n    var rng = RandID.ir(\\stream.ir(0)), init = RandSeed.ir(1, seed);\n    var choose = { |list| Select.kr(style, list) };\n    var t = Line.ar(0, dur, dur, doneAction: 2);\n    // The open and cupped hands excite the same number of oscillators.\n    // The cupped hand uses three contacts, from fingertips to palm to heel.\n    // Rows give frequency, delay, rise and damping (ms), phase and level.\n    var openHand = [\n        [925.683, 11.2925, 0.2, 23.76, -1.39429, 0.0801799, 0.151648, 0.137951],\n        [962.579, 3.01119, 0.691549, 30.7572, 0.170802, 0.054478, 0.0952562, 0.108318],\n        [1240.42, 12.2708, 0.2, 21.6625, 3.94412, 0.104526, 0.162145, 0.150943],\n        [1338.73, 9.83628, 2.8339, 26.1433, 4.1819, 0.0531309, 0.0850819, 0.102679],\n        [1035.32, 37.0641, 1.50031, 3.94862, -3.25793, -0.160632, -0.191477, -0.315973],\n        [1535.56, 0.817008, 0.2, 41.0333, 0.427524, 0.0400478, 0.0957323, 0.0525051],\n        [1725.59, 35.0255, 0.393941, 2.37869, -6.67722, 0.182085, 0.0646094, 0.380139],\n        [863.314, 2.80106, 1.0475, 32.8951, 3.04394, 0.0478443, 0.0287347, 0.0840678],\n        [2023.2, 0, 1.16753, 1, 9.32359, 0.264931, 0.293777, 0.246239],\n        [743.308, 0.306662, 0.2, 5.33402, 0.428709, 0.127974, 0.132227, 0.0900963],\n        [1886.35, 9.09297, 0.2, 15.0773, 4.37437, 0.0752494, 0.10948, 0.0453254],\n        [1374.03, 27.3348, 1.41805, 30.9185, -1.94332, 0.0440284, 0.0490074, 0.0719115],\n        [1277.74, 32.3532, 0.617535, 19.0879, -1.95892, 0.0426176, 0.0935698, 0.0947668],\n        [1652.84, 15.0535, 3.51789, 20.3026, -12.0238, -0.0313242, -0.0577469, -0.0613132],\n        [2451.2, 0.861211, 0.2, 28.3975, 0.956815, 0.0278531, 0.103351, 0.0103187],\n        [1026.88, 0.985941, 0.2, 31.0703, 3.80884, 0.0366278, 0.0299355, 0.0374339]\n    ];\n    var closedHand = [\n        [923.674, 14.0443, 0.783261, 38.2428, -0.45097, 0.0787374],\n        [962.38, 3.67866, 0.258862, 29.1218, 0.949422, 0.0962782],\n        [1240.53, 12.1116, 0.152437, 30.2181, -2.28109, 0.107234],\n        [1335.29, 11.7423, 3.55922, 25.2651, -1.69419, 0.0819345],\n        [1026.69, 38.0471, 1.21097, 3.0184, 2.13956, 0.289577],\n        [1723.18, 35.2665, 0.762893, 5.39741, -1.11941, 0.17178],\n        [859.387, 4.40041, 0.303249, 41.1636, -1.7467, 0.0558125],\n        [1500.36, 0.852132, 1.04659, 0.850005, 1.64866, 0.273076],\n        [753.491, 0.980429, 5.20975, 0.933595, 0.331003, 0.379888],\n        [1267.2, 32.4487, 0.49019, 15.3897, 0.911125, 0.110166],\n        [1648.79, 20.5087, 1.45028, 1.51764, -2.09228, 0.282282],\n        [2369.04, 0.733003, 0.529744, 2.50594, -0.952381, 0.253396]\n    ];\n    var cuppedHit = choose.([0, 0, 1, 0]);\n    var palm = Mix(openHand.collect { |mode, i|\n        var other = closedHand[i];\n        var shape = if(other.isNil, { mode }, {\n            5.collect { |j| Select.kr(cuppedHit, [mode[j], other[j]]) }\n        });\n        var pressure = choose.([mode[5], mode[6], if(other.isNil, { 0 }, { other[5] }), mode[7]]);\n        var age = (t * 1000 - shape[1]).max(0);\n        var rise = (age / shape[2]).min(1);\n        var decay = ((age - shape[2]).max(0).neg / shape[3]).exp;\n        SinOsc.ar(shape[0], shape[4], pressure) * rise * decay\n    });\n    var grain = WhiteNoise.ar + (WhiteNoise.ar * [0.49, -0.49]);\n    var breath = BLowPass4.ar(BHiPass4.ar(grain, 3510, 0.72), choose.([10900, 4850, 4570, 12000]), 0.66);\n    var tip = EnvGen.ar(Env([0, 1, 0.74, 0.43, 0.27, 0.13, 0],\n        [0.0006, 0.0074, 0.011, 0.018, 0.036, 0.064]));\n    var click = breath * choose.([0.169, 0.06, 0.052, 0.25]) * tip * snap;\n    var heel = BPF.ar(grain, 640, 0.29) * choose.([0.31, 0.24, 0.37, 0.73]);\n    var fingers = BPF.ar(grain, 2260, 0.46) * choose.([0.51, 0.86, 0.36, 0.74]);\n    var hit = EnvGen.ar(Env([0, 1.02, 0.77, 0.51, 0.187, 0.045, 0],\n        [0.0014, 0.008, 0.017, 0.029, 0.032, 0.042]));\n    var slap = BLowPass4.ar((heel + fingers) * hit, 3100, 0.66);\n    var rebound = EnvGen.ar(Env([0, 0.12, 0.48, 1, 0.61, 0.22, 0],\n        [0.009, 0.017, 0.04, 0.029, 0.025, 0.036]));\n    var wind = WhiteNoise.ar(1 ! 2);\n    var back = BPF.ar(wind, 1190, 0.54) * (rebound * 0.24);\n    var pressure = EnvGen.ar(Env([stick, stick, 1, sustain], [0.004, 0.011, 0.067]));\n    var fingertips = EnvGen.ar(Env([0.81, 0.94, 1.25, 1.14, 0.94, 0.891, 0.97],\n        [0.002, 0.004, 0.009, 0.02, 0.028, 0.06]));\n    var knuckles = BPF.ar(grain, 1740, 0.25, 0.145) * EnvGen.ar(Env(\n        [0, 1, 0.46, 0.76, 0.13, 0], [0.00043, 0.016, 0.03, 0.026, 0.021]));\n    var strike = (palm + (click * fingertips) + slap + back + knuckles) * pressure;\n    var balance = [\n        [2.591, -0.144, 2.197, -1.065, -1.291, 0.226, 1.968, -0.412, -2.89, -0.697, 0.463],\n        [3.956, 0.134, 2.834, 3.876, -1.791, -4.809, -2.403, -1.301, -1.138, -0.426, -0.142],\n        [-4.203, 3.059, 1.271, 4.353, -0.332, -2.54, 1.058, 0.055, -0.268, -0.017, 0.056],\n        [-5.197, -9.424, -3.597, -7.147, -12.022, -10.785, -2.268, -1.359, -3.051, -11.465, -12.2]\n    ];\n    var sound = kitTone.(strike, balance, style, brightness, width);\n    var muted = BLowPass4.ar(sound, choose.([18300, 4360, 4760, 15300]), 0.74);\n    // A closed hand opens at the wrist. The second slap carries the width.\n    var wrist = EnvGen.ar(Env([1, 1, 0.91, 1.09, 1.39, 0.82, 1],\n        [0.003, 0.012, 0.022, 0.027, 0.041, 0.027], \\sine));\n    var strikeWidth = EnvGen.ar(Env([0.47, 0.73, 1.06, 1.26, 1],\n        [0.009, 0.013, 0.034, 0.051]));\n    var together = (muted[0] + muted[1]) * 0.5;\n    var cupped = (together + ((muted - together) * strikeWidth)) * wrist;\n    // Air rushes between the fingers twice, followed by the soft palm return.\n    var vent = EnvGen.ar(Env([0, 1.07, 0.78, 1.11, 1.36, 1.16, 0.97, 0.51, 0.19, 0],\n        [0.00065, 0.0058, 0.005, 0.009, 0.007, 0.013, 0.012, 0.021, 0.044]));\n    var rasp = BPF.ar(grain, 3070, 0.52) * 0.415 + BPF.ar(grain, 2180, 0.273) * 0.328\n        + BPF.ar(grain, 1660, 0.38) * 0.362;\n    var rush = BLowPass4.ar(rasp, 3520, 0.71) * vent;\n    var touch = BLowPass4.ar(BPF.ar(wind, 3340, 0.266), 4640, 0.75) * EnvGen.ar(Env(\n        [0, 0.336, 0.115, 0.02, 0.126, 0], [0.00041, 0.005, 0.007, 0.051, 0.046]));\n    var brush = BPF.ar(grain, 6610, 0.21) * 0.011 + BPF.ar(grain, 4770, 0.33) * 0.045;\n    var hiss = BLowPass4.ar(brush, 6780, 0.64) * vent * snap;\n    var tremor = EnvGen.ar(Env([0, 0.15, 0.35, 0.40, 1.21, 1.26, 0.62, 0.22, 0],\n        [0.004, 0.010, 0.017, 0.018, 0.013, 0.015, 0.017, 0.062]));\n    var reboundTone = BPF.ar(wind, 990, 0.32) * 0.54 + BPF.ar(wind, 2070, 0.33) * 0.334;\n    var edge = BLowPass4.ar(reboundTone, 2730, 0.72) * tremor;\n    var heelPressure = EnvGen.ar(Env([0.99, 0.97, 1.16, 1.16, 1.91, 1.68, 1.04],\n        [0.01, 0.012, 0.018, 0.016, 0.02, 0.022]));\n    var roll = EnvGen.ar(Env([0, 0.42, 0.29, 0.68, 1, 0.42, 0.1, 0],\n        [0.001, 0.009, 0.014, 0.026, 0.024, 0.031, 0.05]));\n    var hollow = BLowPass4.ar(BPF.ar(wind[0], 1040, 0.227, 0.426)\n        + BPF.ar(wind[0], 1630, 0.334, 0.21), 2280, 0.71);\n    var grip = EnvGen.ar(Env([stick, 1, 1, sustain.sqrt, 1], [0.01, 0.032, 0.024, 0.067]));\n    var open = (rush + hiss + touch) + (edge * 0.59) + (palm * heelPressure * 1.34);\n    var centerStrike = ((open[0] + open[1]) * 0.5) + (hollow * roll);\n    var wall = BLowPass4.ar(BPF.ar(wind[1], 894, 0.26, 0.385)\n        + BPF.ar(wind[1], 1450, 0.25, 0.197), 1950, 0.76);\n    var wallLevel = EnvGen.ar(Env([0, 0.51, 1.05, 1.0, 1.1, 0.89, 0.39, 0.16, 0],\n        [0.003, 0.012, 0.012, 0.016, 0.034, 0.02, 0.026, 0.045]));\n    var spreadStrike = EnvGen.ar(Env([0.45, 0.44, 0.396, 0.51, 1.06], [0.006, 0.012, 0.039, 0.033]));\n    var diffuse = (open[0] - open[1]) * 0.5 * spreadStrike;\n    var unison = centerStrike + ((diffuse + (wall * wallLevel)) * [1, -1] * width);\n    var intro = BHiShelf.ar(unison, 3780, 0.87, brightness) * grip;\n    var hardAttack = EnvGen.ar(Env([1, 1, 1.58, 1.25, 1], [0.003, 0.002, 0.005, 0.015]));\n    var hardWidth = EnvGen.ar(Env([0.44, 0.58, 1, 1.29, 1], [0.004, 0.006, 0.01, 0.027]));\n    var hardMid = (sound[0] + sound[1]) * 0.5;\n    var exposed = (hardMid * hardAttack) + ((sound - hardMid) * hardWidth);\n    var close = Select.ar(style, [sound, cupped, intro, exposed]);\n    var chamber = FreeVerb2.ar(close[0], close[1], 1, 0.69, 0.44);\n    var baffle = EnvGen.ar(Env([0.42, 0.44, 0.96, 1.41, 1.1], [0.173, 0.08, 0.044, 0.23]));\n    var reflection = (chamber * room * choose.([1, 1.25, 1.12, 1.1]) * (t * choose.([-11.5, -0.26, -0.49, -11.5])).exp);\n    // A narrow hall blooms on the exposed clap at the break.\n    var foot = BPF.ar(wind, 553, 0.10, 0.094) + BPF.ar(wind, 1168, 0.104, 0.146);\n    var walls = BPF.ar(wind, 2240, 0.102, 0.17) + BPF.ar(wind, 4090, 0.22, 0.028);\n    var roomTone = BLowPass4.ar(foot + walls, 4450, 0.72);\n    var fade = EnvGen.ar(Env([0, 0, 0.72, 0.89, 0.85, 0.61, 0.49, 0.29, 0],\n        [0.04, 0.049, 0.115, 0.19, 0.39, 0.42, 0.82, 0.92]));\n    var space = roomTone * fade * (dur > 3.5) * 0.32;\n    // Other room throws follow the pitch register of the clap.\n    var floor = BHiPass4.ar(wind, register * 11.3, 0.8);\n    var field = BLowPass4.ar(floor, register * 20, 0.71)\n        + BPF.ar(floor, register * 12.3, 0.042, 1.4)\n        + BPF.ar(floor, register * 14.34, 0.051, 0.83)\n        + BPF.ar(floor, register * 15.75, 0.04, 0.92);\n    var gate = EnvGen.kr(Env([0, 0, 0.82, 1, 0.54, 0.27, 0],\n        [0.028, 0.045, 0.068, 0.32, 0.37, 0.169] * dur, \\sine));\n    var center = field[0], side = field[1] * 0.75;\n    var echo = [center + side, center - side] * (hall * gate);\n    var tail = reflection * (baffle + ((1 - baffle) * (style < 0.5)));\n    var dry = close / (1 + (((close * amp).abs - 0.55).max(0) * 1.08));\n    stackOut = voicing.((dry + tail + space + echo) * amp * ((dur - t) * 18).min(1),\n        [[890, -0.188], [1850, -0.214], [2840, -0.57], [4980, -0.604], [9040, -0.187]]);\n    palms = shapeNote.(stackOut, dur,\n        [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92, 95, 98, 101, 104, 107, 110, 113, 116, 119, 122, 125, 128, 131, 134, 137, 141, 146, 151, 156, 161],\n        [12, 66, 120, 174, 228, 282, 336, 390, 444, 498, 552, 606, 660, 714, 768, 822, 876, 930, 984, 1038, 1092, 1146, 1200, 1254, 1308, 1362, 1416, 1470, 1524, 1578, 1632, 1686, 1740, 1794, 1848, 1902, 1956, 2010, 2064, 2360, 2730, 3170, 3520, 3860],\n        [11, 55, 110, 170, 310, 665, 1170, 1830, 2590, 3470],\n        [571, 773, 1140, 1450, 1840, 2670, 3350, 4750, 7840, 11600, 15100]);\n    OffsetOut.ar(out, voiceBody.(palms - (BPF.ar(palms, 15100, 0.21) * \\felt.ir(0))));\n}),\n\nSynthDef(\\shaker, { |out=16, amp=1, dur=0.084, seed=1, tap=0, pan=0, hz=1150, width=1, brightness=0, stick=1, sustain=1, shell=0|\n    var stackOut;\n    var rng = RandID.ir(\\stream.ir(0)), init = RandSeed.ir(1, seed);\n    var grain = WhiteNoise.ar + (WhiteNoise.ar * [0.54, -0.54]);\n    var beads = BHiPass4.ar(grain, 7420, 0.72) + BPF.ar(grain, 9480, 0.23, 1.02);\n    var sand = BLowPass4.ar(beads, 11700, 0.72) + BPF.ar(grain, 4850, 0.5, 0.14);\n    var sweep = EnvGen.ar(Env([0, 0.58, 0.94, 0.999, 0.74, 0.4, 0],\n        [0.044, 0.041, 0.093, 0.076, 0.229, 0.517] * dur));\n    // A pitched tap uses the metal cap instead of a full shake.\n    var t = Line.ar(0, dur, dur);\n    var cap = Mix([\n        [753, 2904, 83.3, 0.049, 0.023, 2.46],\n        [914, 14118, 7.1, 2.5, 0.021, 1.18],\n        [1070, -11351, 4.74, 2.28, 0.053, 2.81],\n        [1154, 619, 10.1, 0, 0.105, 0.043],\n        [1234, 1868, 22.14, 0.004, 0.068, -0.96],\n        [1558, -14301, 14.6, 1.03, 0.02, -2.21],\n        [1693, 632, 17.36, 0, 0.054, 2.78],\n        [1981, -7571, 69.3, 0.001, 0.038, -0.58]\n    ].collect { |mode|\n        var freq = (mode[0] + (t * mode[1])) * (hz / 1150);\n        var env = (t * (-1000 / mode[2])).exp * (0.9 + (200 * t)).pow(mode[3]);\n        SinOsc.ar(freq, mode[5] + (pi / 2), mode[4]) * env\n    });\n    var knock = EnvGen.ar(Env([0, 1, 1, 0], [0.0015, 0.0435, 0.009], \\sine));\n    var grains = BLowPass4.ar((sand * 0.85).tanh * sweep * 0.26, 15900, 0.7);\n    var sound = Select.ar(tap, [grains, (cap * knock) ! 2]);\n    var balance = [\n        [-0.015, -0.112, -0.178, -0.153, 1.106, 0.571, -2.743, -3.039, -2.824, -6.053, -3.879],\n        [-1.041, -0.807, 0.892, -5.166, 10.728, 14, 0.192, -8.744, -7.378, -6.05, -3.288]\n    ];\n    var shape = EnvGen.ar(Env([stick, stick, 1, sustain], [0.004, 0.011, dur * 0.69]));\n    var voice = kitTone.(sound, balance, tap, brightness, width);\n    var signal = BPeakEQ.ar(voice, 4750, 0.85, shell) * shape;\n    Line.kr(0, 1, dur, doneAction: 2);\n    stackOut = voicing.(Balance2.ar(signal[0], signal[1], pan, amp),\n        [[2000, 0.99], [4980, 0.495], [8000, -0.071], [15100, -3.188]]);\n    OffsetOut.ar(out, shapeNote.(stackOut, dur,\n        [2, 7, 12, 17, 22, 27, 32, 37, 42, 47, 52, 57, 62, 67, 72, 77],\n        [20, 75],\n        [16, 62],\n        [1730, 2150, 3150, 4950, 8400, 12100, 15310]));\n}),\n\n// Two pickup positions and a quiet sympathetic echo. The FM core passes\n// through a soft drive stage, the pickup and bridge keep their own phase.\nSynthDef(\\pluck, { |out=20, amp=1, dur=0.109, freq=316, pick=0, snap=1, width=1, color=0|\n    var stackOut;\n    var choose = { |a, b, c| Select.kr(pick, [a, b, c]) };\n    var t = Line.ar(0, dur, dur, doneAction: 2);\n    var u = (t - choose.(0.00814, 0.011122, 0.028798)).max(0);\n    var attack = choose.(0.013441, 0.014456, 0.008207);\n    var hold = choose.(0.046165, 0.045242, 0.025535);\n    var release = choose.(0.007595, 0.011314, 0.010644);\n    var velocity = choose.(0.19626, 0.264637, 0.098465);\n    var drive = choose.(0.76427, 1.049905, 0.100002);\n    var pitch = freq + choose.(-6.294938, -5.189645, -50.070593) + ((t - 0.04) * choose.(134.602997, 108.853981, 961.046276));\n    var slip = (u * choose.(39.620224, 112.08906, 20.0).neg).exp * choose.(-0.903795, -0.395049, 1.476478);\n    var phase = (pitch * t * 2pi) + choose.(1.262374, 3.5236, 14.998836) + slip;\n    var core = (phase - (choose.(0.239715, -0.246277, 0.000137) * phase.sin)).sin;\n    var bridge = ((phase * 2) + choose.(-2.836915, -3.517236, 10.289954)).sin * choose.(0.092414, 0.377841, 0.042813)\n        + (((phase * 3) + choose.(-7.219789, -7.882965, 5.879216)).sin * choose.(0.122952, 0.146832, 0.103672))\n        + (((phase * 4) + choose.(-9.079825, -4.195083, -4.013957)).sin * choose.(0.023807, 0.051823, 0.037588));\n    var envelope = (u / attack).min(1) * (u * choose.(8.922507, 9.068626, 22.984956).neg).exp\n        * ((hold - u).min(0) / release).exp * velocity;\n    var string = (core * drive).tanh / drive.tanh * envelope;\n    var pickup = bridge * envelope;\n    var contact = choose.(0.014875, 0.016398, 0.024601);\n    var press = (t / 0.003).min(1) * ((contact - t).min(0) / choose.(0.011212, 0.044, 0.03484)).exp;\n    var angle = (t * freq * 2pi) + (t * 53 * choose.(0.02304, 0.156471, -0.052219));\n    var nut = (angle + choose.(-0.544073, -0.439571, 0.020007)).sin * choose.(0.010924, 0.013783, 0.019493) + (((angle * 2) + choose.(-0.42256, -0.496039, -0.003568)).sin * choose.(-0.01538, -0.030521, -0.022273))\n        + (((angle * 3) + choose.(0.324861, 4.525405, -1.563757)).sin * choose.(-0.018139, -0.012615, 0.009444)) * press;\n    var touch = ((angle * 4) + choose.(-0.662838, 2.108863, 0.899362)).sin * choose.(-0.009014, -0.12, 0.005723) * ((t - contact) / choose.(0.013171, 0.00195, 0.027)).squared.neg.exp;\n    var click = ((angle * 7) + (angle.sin * 5)).sin * press * choose.(0.013, 0.013, 0.002);\n    var edge = LFSaw.ar(freq * [2.977, 3.01], [0.32, 0.11]);\n    var grit = BPF.ar(edge, 5580, 0.85) * choose.(0.036, 0.039, 0.004) * press;\n    var chime = ((angle * 4) + 0.02).sin * envelope * choose.(0.142, 0.07, 0.18);\n    var bounce = SinOsc.ar(freq * 0.995, 0.77) * choose.(0.011, 0.002, 0.012)\n        * (1 - ((t - 0.078) / 0.023).squared).max(0);\n    var finger = (nut + touch + click + chime) * snap + bounce;\n    var dry = string + pickup + finger;\n    var side = (string * choose.(0.138901, 0.158089, -0.253829)) + (pickup * choose.(0.036332, 0.130098, -0.130544)) + (nut * choose.(-0.06668, -0.056195, 0.018984)) + (touch * choose.(0.02415, 0.170633, 0.001742))\n        + (phase.cos * envelope * choose.(-0.004477, -0.012622, 0.65829)) * width;\n    var tone = BHiShelf.ar([dry + side, dry - side] + grit, 560, 0.8, color);\n    stackOut = voicing.(tone * ((dur - t) / 0.005).min(1) * amp,\n        [[291, -2.114], [524, 2.806], [890, -2.417], [1230, 0.308], [2140, 6.627], [3610, 0.818], [6300, 1.251]]);\n    OffsetOut.ar(out, voiceBody.(shapeNote.(stackOut, dur,\n        [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92, 95, 98, 101, 104, 107, 110, 113, 116],\n        [20, 75, 130],\n        [19, 64, 106],\n        [286, 443, 656, 893, 1230, 1820, 3010, 4420])));\n}),\n\n// A gated reed core and a separate pulse pair with a moving bandpass. The last\n// stop adds a wide, soft pulse in the gap before the second hook.\nSynthDef(\\lead, { |out=6, amp=1, dur=0.23, freq=158.35, stop=0, edge=1, width=1, room=0, color=0, bite=0|\n    var stackOut, reedsOut;\n    // In the break, one key excites three detuned fundamentals,\n    // an octave, a twelfth and a fourth harmonic across both sides.\n    var pipes = [[156.5, 0.027, 0.028],\n        [156.5, 0.068, 0.028],\n        [156.5, 0.111, 0.028],\n        [156.5, 0.154, 0.028],\n        [156.5, 0.197, 0.028],\n        [156.5, 0.24, 0.028],\n        [156.5, 0.282, 0.028],\n        [151.0, 0.038, 0.032],\n        [151.0, 0.105, 0.032],\n        [151.0, 0.173, 0.032],\n        [151.0, 0.241, 0.032],\n        [160.0, 0.065, 0.029],\n        [160.0, 0.138, 0.029],\n        [160.0, 0.213, 0.029],\n        [313, 0.04, 0.041],\n        [313, 0.112, 0.041],\n        [313, 0.184, 0.041],\n        [313, 0.256, 0.041],\n        [469.5, 0.041, 0.039],\n        [469.5, 0.11, 0.039],\n        [469.5, 0.179, 0.039],\n        [469.5, 0.248, 0.039],\n        [626, 0.066, 0.049],\n        [626, 0.195, 0.049]];\n    var seconds = Line.ar(0, dur * SampleRate.ir, dur) * SampleDur.ir;\n    var partials = Mix(pipes.collect { |pipe, i|\n        var control = { |index| (\"pipe\" ++ ((i * 4) + index)).asSymbol.ir(0) };\n        var strength = [control.(0), control.(1)];\n        var angle = [control.(2), control.(3)];\n        var dist = (seconds - pipe[1]) / pipe[2];\n        SinOsc.ar(freq * (pipe[0] / 154.7), angle, strength) * (dist.squared * -0.5).exp\n    });\n    var select = { |values| Select.kr(stop, values) };\n    var root = select.([158.35, 79.7, 131, 313, 77.78, 156.3, 154.7]);\n    var onset = select.([0.010, 0.008, 0.038, 0.006, 0.008, 0.010, 0]);\n    var t = Line.ar(0, dur, dur, doneAction: 2);\n    var u = (t - onset).max(0), ratio = freq / root;\n    var throat = select.([314, 320, 505, 626, 150, 627, 154]);\n    var envelope = (u / 0.0023).min(1) * ((u - select.([0.054, 0.055, 0.065, 0.061, 0.065, 0.06, 0])).max(0)\n        * select.([-50, -48, -24, -51, -19, -55, -16])).exp;\n    var off = ((dur - t) / 0.025).min(1) * ((0.231 - t) / 0.032).clip(0, 1);\n    // Each reed has its own center frequency, phase, pitch drift,\n    // attack bend and gain. The selected register sets all three.\n    var reeds = [\n        [\n            [144.84147, 3.905262, 154.165585, -8.161375, 0.111956],\n            [240.944964, 4.108661, -40.715569, -1.06806, 0.09064],\n            [364.213244, 0.675576, -100.0, -6.0, 0.035925],\n            [308.288625, 0.894376, 76.100338, -1.948188, 0.203853],\n            [82.436924, 3.543331, -86.017379, -1.74713, 0.069355],\n            [159.880524, 0.572917, -59.293305, 1.192481, 0.048032],\n            [0.0, 0.0, 0.0, 0.0, 0.0]\n        ],\n        [\n            [324.893664, -0.460212, -117.344977, 4.6258, 0.197074],\n            [315.845658, 1.683379, 70.194489, -0.578935, 0.118692],\n            [470.577293, 2.564691, 34.657139, -5.831676, 0.058015],\n            [639.489414, -4.843573, -164.745022, 8.392628, 0.061413],\n            [154.390671, -1.508298, 49.421788, 3.285258, 0.044255],\n            [314.668807, -1.216055, -37.905395, 3.502715, 0.172288],\n            [0.0, 0.0, 0.0, 0.0, 0.0]\n        ],\n        [\n            [498.818899, -8.078556, -426.991447, 11.936519, 0.032648],\n            [415.400744, -0.334294, -209.11687, 7.443175, 0.048513],\n            [495.38135, 7.100593, 84.940784, -4.887306, 0.075268],\n            [940.69317, -0.329977, -81.568139, 3.510059, 0.025228],\n            [236.293118, -0.402199, -61.782053, -0.381201, 0.02137],\n            [633.882946, 0.8739, -57.410471, 5.027503, 0.054776],\n            [0.0, 0.0, 0.0, 0.0, 0.0]\n        ]\n    ];\n    var core = Mix(reeds.collect { |stops|\n        var p = stops.flop.collect(select);\n        var angle = u * ratio * (p[0] + (p[2] * (u - 0.04))) * 2pi;\n        (angle + p[1] + ((u / -0.011).exp * p[3])).sin * p[4]\n    });\n    // A rounded pulse has two quadrature components. Radius controls\n    // the softened edge, phase controls where the oscillator resets.\n    var shape = { |angle, radius, first=0, second=0|\n        var c = angle.cos, s = angle.sin;\n        var gain = (1 + radius.squared - (2 * radius * c)).reciprocal;\n        var x = ((c - radius) * gain) - (first * c) - (second * radius * ((c * c) - (s * s)));\n        var y = (s * gain) - (first * s) - (second * radius * 2 * c * s);\n        [x, y]\n    };\n    var base = select.([157.95445, 78.661114, 126.715701, 313.451629, 82.292145, 625.155251, 0.0]);\n    var sweep = select.([0.41662, 19.865912, 21.023448, 4.791518, 4.469043, 2.9411, 0.0]);\n    var angle = (base + ((t - 0.038) * sweep)) * t * ratio * 2pi + select.([0.952493, 0.56585, 7.33331, 2.462925, -1.316671, 1.231763, 0.0]);\n    var pressure = shape.(angle, select.([0.937071, 0.934531, 0.863307, 0.894494, 0.24, 0.784865, 0.0]));\n    var flute = (pressure[0] * select.([-0.013312, 0.003254, 0.0, 0.021705, 0.0, 0.032416, 0.0])) + (pressure[1] * select.([-0.010312, 0.009873, -0.0, 0.018652, -0.0, 0.037594, 0.0]));\n    var onsetGate = (u / 0.0023).min(1) * ((0.093 - t) / 0.026).clip(0, 1);\n    var pan = select.([0.148, 0.161, -0.109, 0.114, 0.125, 0.113, 0]);\n    // The register determines the bend, phase, damping and stereo\n    // balance of two oscillators that widen as the body shuts off.\n    var aperture = select.([0, 1, 0, 2, 0, 3, 0]);\n    var rails = [\n        [\n            [157.85459, 2.302164, -1.513544, 0.9208, 0.013668, -0.006497, 0.021405, -0.006144],\n            [80.904959, -2.283296, 4.636529, 0.827, 0.022556, -0.00034, -0.021686, 0.014497],\n            [312.967711, -2.209695, -7.932058, 0.845935, 0.025465, -0.012477, -0.056772, 0.014786],\n            [622.867759, -2.779361, -29.269768, 0.481, 0.118088, -0.084126, -0.023506, -0.00277]\n        ],\n        [\n            [158.116965, -1.89004, -3.12586, 0.90735, -0.009138, 0.015224, -0.000805, -0.002593],\n            [79.98429, -1.744839, -1.850852, 0.934515, -0.010788, -0.001752, -0.0089, 0.000315],\n            [314.377986, 2.613534, -13.209464, 0.633, 0.060453, -0.060606, -0.028315, 0.05029],\n            [624.872073, 2.570002, -9.493522, 0.58651, -0.082025, 0.035448, 0.052624, -0.079457]\n        ]\n    ];\n    var time = t - 0.145;\n    var slope = select.([0.804, 0.468, 0, 1.632, 0, 2.544, 0]);\n    var first = select.([0.99, 1, 0, 0.78, 0, 0.26, 0]);\n    var second = select.([0.67, 1, 0, 0, 0, 0, 0]);\n    var wide = Mix(rails.collect { |registers|\n        var p = registers.flop.collect { |values| Select.kr(aperture, values) };\n        var a = ((p[0] + (p[2] * time)) * time * ratio * 2pi) + p[1];\n        var r = p[3] * ((0.096 - t).min(0) * slope).exp;\n        var v = shape.(a, r, first, second);\n        (v[0] * p[4..5]) + (v[1] * p[6..7])\n    });\n    var release = ((t - 0.065) / 0.028).clip(0, 1) * ((0.119 - t).min(0) * 3.6).exp;\n    var sustain = select.([1.48, 1.36, 0, 1.13, 0, 1.1, 0]);\n    var resonance = BPeakEQ.ar(wide, 1260, 0.8, bite) * release * sustain;\n    // Separate breath and throat give the short answer its vowel motion.\n    var grain = LFSaw.ar(freq * [0.928, 0.913], [0.33, 0.47]);\n    var breath = BLowPass4.ar(HPF.ar(grain, throat * 1.28), 4070, 0.87);\n    var formant = SinOsc.ar((650 - (u * 784)) * ratio, 0.3, 0.036)\n        + SinOsc.ar((373 - (u * 275)) * ratio, 0.5, 0.044)\n        + SinOsc.ar((254 - (u * 268)) * ratio, 0.45, 0.024)\n        + (SinOsc.ar((997 + (u * 4350)) * ratio) * 0.022);\n    var reply = (formant + (breath * 0.149)) * (1 - (stop - 2).abs).max(0);\n    var attack = (flute * onsetGate) + resonance;\n    var support = SinOsc.ar(freq * select.([5, 8, 18, 3, 6, 6, 1]) * [0.996, 1.003], [0.1, -0.3])\n        * select.([0.011, 0.013, 0.018, 0.026, 0.005, 0.012, 0]);\n    var bodyGain = select.([1.03, 1.02, 1.04, 1.04, 1, 1, 1]);\n    var direct = ((core * bodyGain * [1 + pan, 1 - pan]) + reply + support) * envelope;\n    var fused = (direct + (attack * edge)) * off;\n    var mirror = CombN.ar(fused.reverse, 0.08, [0.073, 0.079], 0.64);\n    var wet = FreeVerb2.ar(mirror[0], mirror[1], 0.79, 0.78, 0.28);\n    var reed = fused + (wet * room);\n    var pulse = partials * amp * (t / 0.016).min(1) * ((0.345 - t) / 0.035).clip(0, 1);\n    var pair = reed;\n    var center = (pair[0] + pair[1]) * 0.5;\n    var mix = center + ((pair - center) * width);\n    var tone = BHiShelf.ar(mix, 2530, 0.71, color);\n    stackOut = voicing.(tone * amp * ((dur - t) / 0.016).min(1),\n        [[258, -0.292], [363, -2.445], [491, 2.572], [797, 3.565], [1240, 0.881], [1740, -3.276], [2810, -0.272], [3900, 0.42]]);\n    stackOut = Select.ar(stop > 5, [stackOut, pulse]);\n    // Filter the difference tones of the close reeds in the break.\n    reedsOut = shapeNote.(stackOut, dur,\n        [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92, 95, 98, 101, 104, 107, 110, 113, 116, 119, 122, 125, 128, 131, 134, 137, 141, 146, 151, 156, 161, 166, 171, 176, 181, 186, 191, 196, 201, 206, 211, 216, 221, 226, 231, 236, 241, 246, 251, 256, 261, 266, 271, 276, 281, 298, 320, 342],\n        [12, 44, 76, 108, 140, 172, 204, 236, 268, 300, 332, 364, 396, 428, 460, 492, 524, 556, 588, 620, 652, 684],\n        [26, 92, 174, 237, 386, 595],\n        [117, 189, 266, 322, 471, 583, 810, 1270, 1790, 2810, 4260, 7170]);\n    OffsetOut.ar(out, voiceBody.(Select.ar(stop > 5, [reedsOut, BHiPass.ar(reedsOut, 32, 1.4142)])));\n}),\n\n// Pitch at the reference key, bow drift, two vibrato and three\n// expression controls, stereo start angles and pickup gains.\nSynthDef(\\stab, { |out=22, amp=1, dur=0.393, freq=246.94, bow=1, rosin=1, width=1, color=0|\n    var stackOut;\n    var t = Line.ar(0, dur, dur, doneAction: 2);\n    var players = [\n        [104.088323, 0.001501, 0.45707, 0.196419, 0.009709, -0.000198, -0.025185, -1.091406, -0.767024, -0.000568, -0.000331],\n        [155.527711, 14.37455, -0.61523, -0.822738, -0.39194, 0.27487, 0.149203, 1.800716, 1.99997, 0.002148, 0.002177],\n        [184.883533, 8.026214, 0.023053, 1.233664, -3.746411, -0.125254, 0.639511, -2.493991, -2.211351, 0.029873, 0.04792],\n        [185.805436, 1.111239, -0.037958, 1.05282, -3.594738, -0.147917, 0.482595, -0.815908, -0.515835, 0.036568, 0.052121],\n        [210.702776, 0.932847, -0.087312, -0.162336, 1.447434, 0.664107, 0.000516, -3.625344, -4.644114, 0.020926, 0.014725],\n        [233.240755, 17.041053, 1.211725, -1.20571, 1.529281, 0.75, 0.75, 0.878221, 0.208149, 0.039343, 0.012088],\n        [235.138735, 13.447841, -0.689728, -0.052644, 2.463787, -0.265973, -0.667287, -1.604037, -1.902193, 0.018736, 0.04047],\n        [244.255946, -1.919239, -1.199957, -1.133374, 1.333883, -0.062233, 0.024395, -3.153507, -3.450754, 0.082922, 0.025176],\n        [250.343677, 8.774223, 0.219335, -1.141973, -7.120773, -0.106756, -0.48173, 3.008341, 2.490647, 0.083333, 0.040183],\n        [263.15642, -17.29767, 0.457648, 0.768078, -2.642474, 0.75, 0.236173, 0.279806, -0.192614, 0.013206, 0.009822],\n        [277.776038, 1.024827, -0.476116, -0.713013, 0.310287, -0.290385, -0.281873, -0.829475, -2.6373, 0.00047, 0.003782],\n        [310.131875, -13.302345, -0.509225, -0.816553, -0.830423, 0.75, -0.75, -0.888495, -1.516153, 0.020351, 0.017068],\n        [317.104434, 9.774587, -0.07992, 0.130924, -6.269733, 0.188377, -0.744764, -1.190082, 4.401237, 0.010395, 0.019961],\n        [468.494805, -22.284223, 0.535123, 0.413438, -9.323089, -0.329833, 0.408365, 1.030305, -2.868036, 0.006905, 0.015567],\n        [624.64549, 1.643089, -0.571693, 1.919641, -0.470579, -0.679847, -0.687126, 3.390282, 3.781373, -0.006495, 0.004796],\n        [746.943209, -10.134555, 0.943977, -0.791076, 5.0, 0.178449, 0.651802, -0.893253, -1.747345, 0.010066, 0.006791],\n        [938.752099, -7.122374, -0.314102, -0.06752, 5.0, -0.277887, -0.401342, 0.007684, -3.637808, 0.002674, 0.013426]\n    ];\n    var section = bowSection.(t, freq, players, 0.33);\n    var edge = ((section * 13).tanh - (section * 1.6));\n    // Flutter starts at the bridge. The higher bow overtones keep\n    // ringing after the section drops its weight.\n    var wind = Mix([0.75, 0.942, 1.004, 1.27].collect { |interval, i|\n        LFSaw.ar(freq * interval * [0.991, 1.009], i * 0.41)\n    });\n    var strings = Mix([1.51, 1.895, 3.79, 3.836, 2.522].collect { |interval, i|\n        var pitch = freq * interval * [0.993, 1.002];\n        var vibrato = SinOsc.ar(5.2 + (i * 0.23), i * 0.82, 0.27);\n        var angle = (t * pitch * 2pi) + vibrato + [i * 0.8, i * 1.1];\n        var body = (angle + (angle.sin * 0.63)).sin;\n        var bowing = (angle * 2).sin + (((angle * 4) + 0.42).sin * 0.39);\n        (body + bowing) * [0.009, 0.011, 0.013, 0.011, 0.007][i]\n    });\n    var contact = EnvGen.ar(Env([0, 0, 1, 0.74, 0.62, 0.4, 0], [0.003, 0.008, 0.059, 0.14, 0.116, 0.059]));\n    var resin = BLowPass4.ar(HPF.ar(wind, freq * 3), freq * 25, 0.8) * contact;\n    var shine = BPeakEQ.ar(resin, freq * 6.6, 1.02, 1.3) * 0.164;\n    var onset = ((t - 0.006) / 0.045).clip(0, 1);\n    var air = strings * contact * (0.58 + (onset * 0.83));\n    var ring = 1 + (((t - 0.109) * 2.1).clip(0, 0.39));\n    var sound = (section * ring) + (HPF.ar(edge, 890) * bow * 0.092)\n        + ((shine + air) * rosin);\n    var center = (sound[0] + sound[1]) * 0.5;\n    var stereo = center + ((sound - center) * width);\n    stackOut = voicing.(BHiShelf.ar(stereo, 2500, 0.81, color) * amp,\n        [[255, -0.069], [421, -0.559], [728, -2.226], [1220, -1.532], [2240, -1.645], [3620, -2.37]]);\n    OffsetOut.ar(out, voiceBody.(shapeNote.(stackOut, dur,\n        [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47, 50, 53, 56, 59, 62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92, 95, 98, 101, 104, 107, 110, 113, 116, 119, 122, 125, 128, 131, 134, 137, 141, 146, 151, 156, 161, 166, 171, 176, 181, 186, 191, 196, 201, 206, 211, 216, 221, 226, 231, 236, 241, 246, 251, 256, 261, 266, 271, 276, 281, 286, 291, 296, 301, 306, 311, 316, 321, 326, 331, 336, 341, 346, 351, 368, 390, 412],\n        [20, 75, 130, 185, 240, 295, 350, 405, 460],\n        [22, 112, 195, 290, 395],\n        [160, 237, 322, 506, 737, 1100, 1620, 2130, 3030, 4910, 7800])));\n}),\n\nSynthDef(\\pad, { |out=24, amp=1, dur=2.03, freq=246.94, bow=1, halo=1, width=1, color=0, choke=99|\n    var stackOut;\n    var t = Line.ar(0, dur, dur, doneAction: 2);\n    var players = [\n        [105.316632, -12.538494, 0.250424, 0.042274, 2.636449, -0.118683, -0.383192, 1.195041, 1.164288, 0.013077, 0.013837],\n        [156.589617, -2.190617, -0.031278, -0.146881, -1.118223, 0.075426, 0.176519, -2.076603, -1.921143, 0.016074, 0.014786],\n        [182.326486, 3.514125, -0.188445, 0.622192, -1.69021, -0.491414, 0.192597, 1.498917, 1.756896, 0.044638, 0.038571],\n        [188.804957, -12.996649, -0.664248, -0.673384, -3.406578, -0.029057, 0.724033, -2.780505, -2.760149, 0.029018, 0.027692],\n        [207.174457, -8.216397, 0.435105, 0.201007, 4.483932, -0.202547, -0.040136, -1.728785, -0.503845, 0.029507, 0.022083],\n        [233.71173, -2.5605, 0.019341, 0.221335, 0.915626, -0.032228, 0.026649, -1.089824, -0.867799, 0.052223, 0.057418],\n        [236.403968, 15.486422, 0.059541, -0.427793, 3.506779, 0.211969, -0.057514, -2.559915, 0.579005, 0.017263, 0.064279],\n        [243.806212, -2.339306, -0.949395, -0.056149, 0.731374, 0.333315, -0.476359, 2.059781, 0.804158, 0.026985, 0.068716],\n        [249.371699, 25.285423, -0.881583, 0.490456, 0.845572, -0.238384, 0.351802, 4.372206, 3.929001, 0.038802, 0.065114],\n        [266.598947, -16.526837, -0.374499, -1.214474, 0.27057, 0.4581, 0.371638, -5.496246, -5.669365, 0.020888, 0.020782],\n        [278.767328, 28.002765, -1.304932, 0.403795, 3.741789, 0.601365, 0.675344, 2.410024, -2.605015, 0.014083, 0.008682],\n        [312.811844, 9.266855, -0.583022, 1.064269, 1.907801, -0.749914, 0.706977, 0.422229, 0.05879, 0.028639, 0.041775],\n        [314.838942, 22.478758, -0.428248, -0.363956, 2.876394, -0.75, 0.624568, 4.573365, 3.956097, 0.017402, 0.042639],\n        [466.118676, -1.998924, -0.416048, 0.716111, -1.258788, -0.334896, 0.659656, -0.401461, -0.050541, 0.003182, 0.005481],\n        [623.239201, 2.93726, 0.725465, 0.574979, -0.147184, -0.200142, -0.034466, 2.974182, 3.090462, 0.005153, 0.003622],\n        [747.912781, -3.223958, 0.019856, 1.087937, 0.206992, 0.607705, -0.354622, -3.20368, 2.381834, 0.003267, 0.005307],\n        [938.035728, 5.526816, 0.626864, -1.195982, 1.481971, 0.250042, 0.065221, 0.679117, 0.621889, -4.4e-05, 0.006158]\n    ];\n    var stroke = (t * 2.8).frac / 2.8;\n    var section = bowSection.(stroke, freq, players, 0.33);\n    var swell = (t / 0.054).min(1) * ((dur - t) / 0.18).min(1);\n    var choir = Mix([-15, -8, -5, -1, 0, 4, 7, 12, 21].collect { |key, i|\n        var pitch = freq * key.midiratio * [0.996, 1.007];\n        var drift = SinOsc.ar(4.4 + (i * 0.17), i, 0.38);\n        var phase = pitch * t * 2pi + drift + [i, i.neg * 0.53];\n        (phase.sin + ((phase * 3).sin * 0.13)) * 0.012\n    });\n    // A quieter bow and a sustained choir fill the spaces between strokes.\n    var shimmer = Mix([0.756, 0.948, 1.132, 1.274].collect { |interval, i|\n        var drift = SinOsc.ar(4.7 + (i * 0.14), i, 0.002);\n        LFSaw.ar(freq * interval * ([0.995, 1.004] + drift), i * 0.61)\n    });\n    var resin = BPF.ar(shimmer, freq * 8.6, 0.48) * 0.052;\n    var contact = ((stroke - 0.005) / 0.012).clip(0, 1)\n        * ((0.36 - stroke) / 0.124).clip(0, 1);\n    var bows = Mix([1.132, 1.895, 3.79].collect { |interval, i|\n        var drift = SinOsc.ar(5.8 + (i * 0.26), i, 0.38);\n        var angle = stroke * freq * interval * 2pi * [0.996, 1.007] + drift;\n        (angle + (angle.sin * 1.95)).sin * 0.017\n    });\n    var cloud = BLowPass4.ar(choir + resin + (bows * contact), freq * 11, 0.79) * halo * swell;\n    var damp = ((choke + 0.016 - t) / 0.016).clip(0, 1);\n    var pressure = 1 + ((stroke * -31).exp * 0.24) + (((stroke - 0.205) * 3).clip(0, 0.36));\n    var sound = (section * pressure * bow * ((1.80 - t) / 0.025).clip(0, 1)) + cloud;\n    var center = (sound[0] + sound[1]) * 0.5;\n    var stereo = center + ((sound - center) * width);\n    stackOut = voicing.(BHiShelf.ar(stereo, 1340, 0.8, color) * amp * damp * ((dur - t) / 0.147).min(1),\n        [[231, -0.286], [324, -1.456], [516, 6.8], [741, 2.355], [1180, 3.838], [1980, -4.431], [3070, -1.895]]);\n    OffsetOut.ar(out, voiceBody.(shapeNote.(stackOut, dur,\n        [2, 7, 12, 17, 22, 27, 32, 37, 42, 47, 52, 57, 62, 67, 72, 77, 82, 87, 92, 97, 102, 107, 112, 117, 122, 127, 132, 137, 141, 146, 151, 156, 161, 166, 171, 176, 181, 186, 191, 196, 201],\n        [20, 75, 130, 185, 240, 295, 350, 405, 460, 515, 570, 625, 680, 735, 790, 845, 900, 955, 1010, 1065, 1120, 1175],\n        [31, 155, 302, 488, 709, 982, 1200, 1510, 1800],\n        [109, 177, 256, 365, 540, 861, 1260, 1870, 3150])));\n}),\n\n// The sweep routes seven articulations through a single mid/side stage.\n// startHz and endHz move the bandpass center or the unison fundamental.\nSynthDef(\\sweep, { |out=14, amp=1, dur=3, seed=1, mode=0, startHz=2780, endHz=6520,\n    spread=1, color=0, tilt=0, focus=0, swell=0, crest=0, floorHz=120, ceilingHz=12000|\n    var stackOut;\n    var u = Line.kr(0, 1, dur, doneAction: 2);\n    var pitch = XLine.kr(startHz, endHz, dur);\n    var gate = (u * 156).min(1) * ((1 - u) * 101).min(1);\n    var noise, moving, mid, high, air, room, wash, rise, fall, lift, fog, spray, mist;\n    var registers, fade, glide, cloud, choices, shaped, center, side;\n\n    RandID.ir(\\stream.ir(0));\n    RandSeed.ir(1, seed);\n    noise = { WhiteNoise.ar } ! 2;\n    moving = BPF.ar(noise, pitch, 0.37 + (focus * 0.6));\n    mid = BPF.ar(noise, 2010, 0.85);\n    room = BPF.ar(noise, 1150, 0.26);\n    high = BPF.ar(noise, 3810, 0.57);\n    air = HPF.ar(noise, 7900);\n    wash = (mid * 0.55) + (room * 0.7);\n\n    rise = ((moving * 0.73) + (mid * 0.19) + (air * 0.137) + (BPF.ar(noise, 730, 0.32) * 0.135)) * u.pow(1.12);\n    lift = ((moving * 0.72) + (mid * 0.44) + (high * 0.18) + (air * 0.122)) * (u * 0.94 + 0.06);\n    fog = ((room * 0.31) + (mid * 0.37) + (high * 0.045)) * (1 - u);\n    spray = (air + (high * 0.3)) * ((1 - u) * 2).min(1);\n    mist = ((mid * 0.33) + (high * 0.15) + (air * 0.019))\n        * (0.72 + SinOsc.kr(1.05, 0, 0.27)) * ((1 - u) * 10).min(1);\n    fall = ((moving * 0.69) + wash + (air * 0.22)) * (1 - u.pow(1.5));\n\n    // The upper registers flare twice over the eight-bar glissando.\n    // Each row describes a frequency multiple, peak gain, center and width.\n    registers = [\n        [1, 0.014, 0.41, 0.38], [2, 0.020, 0.61, 0.35],\n        [4, 0.022, 0.62, 0.33], [6, 0.012, 0.74, 0.38],\n        [8, 0.016, 0.72, 0.29], [10, 0.024, 0.84, 0.19],\n        [12, 0.019, 0.87, 0.11], [14, 0.009, 0.81, 0.10],\n        [10, 0.0045, 0.27, 0.17], [12, 0.0034, 0.24, 0.22],\n        [14, 0.0028, 0.29, 0.18]\n    ];\n    fade = ((u - 0.025) * 6.5).clip(0, 1).squared * ((0.95 - u) * 9).clip(0, 1);\n    glide = pitch.min(1050);\n    cloud = Mix(registers.collect { |row, i|\n        var weight = (((u - row[2]) / row[3]).squared * -0.5).exp * row[1];\n        var stack = Mix.fill(5, { |j|\n            var detune = ((j - 2.12) * 0.0079) + (0.002 * (i % 3));\n            var vibrato = SinOsc.kr(0.15 + (j * 0.041), i + j, 0.0017);\n            var phase = [i * 2.6 + j, j * 3.7 + i];\n            SinOsc.ar(glide * row[0] * (1 + detune + vibrato), phase)\n        });\n        stack * weight * 0.632\n    });\n    cloud = (cloud * fade) + (LPF.ar(HPF.ar(\n        LFSaw.ar(glide * [1.006, 0.994]), 480), 5410) * 0.041 * u.squared\n        * (1 - ((u - 0.84) * 6.25).clip(0, 1)));\n\n    choices = [rise, fall, cloud, lift, fog, mist, spray];\n    shaped = choices.flop.collect { |channel| Select.ar(mode, channel) };\n    shaped = LPF.ar(HPF.ar(shaped, floorHz), ceilingHz);\n    shaped = shaped + (BPF.ar(shaped, 4200, 0.72) * color) + (HPF.ar(shaped, 3800) * tilt);\n    center = (shaped[0] + shaped[1]) * 0.5;\n    side = (shaped[0] - shaped[1]) * 0.5 * spread;\n    gate = gate * (1 + (swell * (u - 0.5)) + (crest * (u * pi).sin));\n    stackOut = voicing.(fxStage.(center, side, gate, dur, [240, 470, 760, 1120, 1600, 2250, 3150, 4400, 6250, 8900, 12600, 16300], [\n        [3.552, 1.281, 0.39, 1.19, -6.425, -2.951, -3.25, -3.301, -5.725, 1.653, -1.56, -8.339],\n        [6.556, -2.811, -0.473, -1.318, -2.201, -5.019, -4.951, -3.781, -5.633, -3.158, -3.978, -8.121],\n        [-4.059, -1.391, -0.959, -1.276, -0.774, -0.703, -1.879, -3.46, -3.921, 3.64, 4.25, 1.681],\n        [8.82, 9.269, 5.101, -1.703, -4.518, 0.13, -0.626, -1.742, -2.216, -0.512, 0.796, -8.972],\n        [2.216, 7.014, -2.183, -0.715, 1.347, 5.375, -6.083, 1.826, 0.505, -3.981, 0.134, 3.448],\n        [1.65, 5.454, 2.784, -2.871, -6.799, -3.093, -1.468, -5.942, -3.279, -4.143, -3.691, -5.971],\n        [0.442, 0.92, 2.932, 5.203, 6.607, 3.262, -7.508, 7.838, 4.373, -0.794, 3.132, -6.208]\n    ], [\n        [2.728, 6.16, 3.994, 6.9, 8.187, 7.467, 6.775, 5.206, 3.009],\n        [11.04, 5.696, 8.073, 7.474, 7.038, 6.758, 6.863, 5.335, 6.701],\n        [13.229, 5.824, 2.552, 1.524, 0.636, 0.746, 4.489, 5.886, 9.188],\n        [-2.859, 5.039, 0.508, 0.478, 1.577, 1.309, 3.18, 3.126, -0.094],\n        [-1.461, -0.557, -9.079, -8.893, -11.335, -10.98, -7.363, -2.715, -2.153],\n        [7.619, 8.226, 5.769, 6.527, 8.745, 7.838, 5.082, 4.087, 6.766],\n        [-3.573, -2.625, -4.045, -4.224, -1.514, -0.643, -5.594, -12.249, -5.271]\n    ], mode) * amp,\n        [[590, 1.227], [1360, 0.2], [2610, 0.843], [4850, -1.133]]);\n    OffsetOut.ar(out, shapeNote.(stackOut, dur,\n        [2, 7, 12, 17, 22, 27, 32, 37, 42, 47, 52, 57, 62, 67, 72, 77, 82, 87, 92, 97, 102, 107, 112, 117, 122, 127, 132, 137, 141, 146, 151, 156, 161, 166, 171, 176, 181, 210, 275, 340, 405, 470, 535, 600, 665, 730, 795, 860, 925, 990, 1055, 1120, 1260, 1650, 2040, 2430, 2820, 3210, 3600, 3990, 4380, 4770, 5160, 5550, 5940, 6330, 6720, 7110, 7500, 7890, 8280, 8670, 9060, 9450, 9840, 10230, 10620, 11010, 11400, 11790, 12180, 12570, 12960, 13350, 13740, 14130, 14520, 14910],\n        [20, 75, 130, 185, 240, 295, 350, 405, 460, 515, 570, 625, 680, 735, 790, 845, 900, 955, 1080, 1615, 2150, 2685, 3220, 3755, 4290, 4825, 5360, 5895, 6430, 6965, 7500, 8035, 8570, 9105, 9640, 10175, 10710, 11245, 11780, 12315, 12850, 13385, 13920, 14455, 14990],\n        [26, 130, 241, 433, 725, 1150, 1630, 2170, 2850, 3500, 4280, 4990, 5840, 6650, 7370, 8150, 9020, 9730, 10630, 11500, 12350, 13140, 13990, 14600, 15110],\n        [620, 1290, 1790, 2420, 3100, 4790, 7300, 11920]));\n}),\n\n// A plunging 34.73 Hz sub with a separate mallet, membrane and release.\nSynthDef(\\subdrop, { |out=26, amp=1, dur=1.48, hz=34.73, decay=0.58057|\n    var stackOut;\n    var t = Line.ar(0, dur, dur, doneAction: 2);\n    var ease = { |x| var z = x.clip(0, 1); z.squared * (3 - (2 * z)) };\n    var contact = (401.0326 - (4125 * t)) * t * 2pi + 2.42962;\n    var skin = ((513.5642 - (5231.517 * t)) * t + 0.6015084) * 2pi;\n    var edge = ((871.155 - (2235.259 * t)) * t - 0.9048508) * 2pi;\n    var onset = ease.(t / 0.0369852) * ease.((0.02719138 - t) / 0.00248379);\n    var strike = (contact.cos * 0.64885) + (skin.cos * 0.298287) + (edge.cos * 0.114537);\n    var thud = (-0.4336691 - (0.477002 * t) - (13.69148 * (t / -0.04576489).exp)) * 2pi\n        - (6.30627 * (t / -0.01979287).exp);\n    var head = thud.cos - ((thud * 2 - 2.303515).cos * 0.06353518) + ((thud * 3 + 1.993067).cos * 0.0405165);\n    // A second membrane starts after contact and falls through the sub.\n    var bend = (((245.1964 - (997.5162 * t) + (143.4122 * t.squared)) * t) - 0.4249012) * 2pi;\n    var knock = (bend.cos - ((bend * 3 + 1.478031).cos * 0.064116)) * 0.19816\n        * (t * -4).exp * ease.((t - 0.023774) / 0.01) * ease.((0.124187 - t) / 0.046);\n    var phase = ((t * (hz - 0.284892)) + 0.559279 - (41.23794 * (t.neg / decay).exp)) * 2pi;\n    var drift = ((t - 0.19) * 7.92022).sin * 0.27073\n        - (1.32891 * ((t - 0.093).max(0) / -0.030436).exp)\n        - (0.92599 * ((t - dur) / 0.040179).exp);\n    // The fundamental settles as the mallet releases. Drive opens\n    // the upper registers progressively, with a lag on the third.\n    var pulse = { |center, span| (((t - center) / span).squared.neg).exp };\n    var base = phase + drift;\n    var settle = ((t * 19.268) + 2.773).cos * pulse.(0.352, 0.327) * 0.11\n        + ((t - 0.8) * 0.0267);\n    var weight = 0.991 + (0.0716 * ease.((t - 1.038) / 0.409))\n        - (0.0631 * pulse.(0.765, 0.164)) + (0.0893 * pulse.(0.0993, 0.0282));\n    var drive = ease.((t - 0.325) / 0.391);\n    var lag = 1 - ease.((t - 0.462) / 0.226);\n    var sway = (t * 4.3).sin * 0.074;\n    var second = (base * 2) + 1.817 - (1.958 * t) + (2.033 * (1 - drive)) + sway;\n    var third = (base * 3) + 1.138 - (1.366 * t) + (1.079 * lag) + sway\n        + (1.045 * pulse.(0.2, 0.09));\n    var fourth = (base * 4) + 5.466 - (4.447 * t) + (4.36 * sway)\n        + (1.428 * (1 - ease.((t - 0.453) / 0.325)));\n    var body = ((base + settle).cos * weight)\n        + (second.cos * ((drive * (0.0291 + (0.1285 * t))) - (0.062 * ((t - 0.1) / -0.03).exp)))\n        + (third.cos * (0.0247 + (0.0739 * ease.((t - 0.164) / 0.13)) + (0.0192 * pulse.(0.5, 0.101))))\n        + (fourth.cos * 0.041 * ease.((t - 0.453) / 0.325))\n        + ((base * 5 + 5.45 - (t * 4.1)).cos * 0.022 * ease.((t - 0.65) / 0.57))\n        + ((base * 6 + 4.09 - (t * 3.25)).cos * 0.007 * ease.((t - 1.03) / 0.3));\n    var blend = ease.((t - 0.097533) / 0.000808);\n    var level = 0.53542 * ease.((t - 0.0266261) / 0.004286) * (t * -0.29483).exp\n        * ease.((dur - t) / 0.046157);\n    var ring = (0.036949 * (t / -0.036).exp * (thud * 4 + 4.431).cos)\n        - (0.05116 * (t / -0.057).exp * (phase + 1.393).cos);\n    var mono = level * ((blend * body) + ((1 - blend) * head * 0.857078))\n        + knock + (strike * onset) + (ring * ease.(t / 0.0025));\n    // A small phase offset opens up the tail without thinning the mono sum.\n    var spread = EnvGen.ar(Env([0.023, 0.017, 0.014, 0.014, 0.028], [0.12, 0.46, 0.18, 0.62], \\sine));\n    var side = (mono * -0.014) - ((phase + drift).sin * level * spread);\n    stackOut = [mono + side, mono - side] * amp;\n    OffsetOut.ar(out, shapeNote.(stackOut, dur,\n        [2, 7, 12, 17, 22, 27, 32, 37, 42, 47, 52, 57, 62, 67, 72, 77, 82, 87, 92, 97, 102, 107, 112, 117, 122, 127, 132, 137, 141, 146, 151, 156, 161],\n        [20, 75, 130, 185, 240, 295, 350, 405, 460, 515, 570, 625, 680, 735, 790, 845, 900, 955, 1010, 1065, 1120, 1175],\n        [26, 131, 306, 592, 940, 1360],\n        [57, 86, 112, 161, 211, 333, 548, 855]));\n}),\n\n// A metal shell struck at the rim. Pressure at opposite walls moves out of phase.\nSynthDef(\\bell, { |out=30, amp=1, dur=1.429, hz=1442, seed=345, width=1|\n    var stackOut;\n    var rng = RandID.ir(\\stream.ir(0)), init = RandSeed.ir(1, seed);\n    var t = Line.ar(0, dur, dur, doneAction: 2);\n    // A glancing strike opens into a diffuse metallic ring. Keep a copy\n    // of each vibrating mode at the center so the shimmer survives mono.\n    // Lower modes emerge as the high rim tones damp out.\n    var partials = [1520, 1815, 2128, 2235, 2720, 2986, 3034, 3088, 3313, 3933, 5119, 6646];\n    var strengths = [0.92, 1.33, 1.17, 0.71, 0.63, 0.97, 2.44, 1.61, 1.01, 3.71, 1.72, 0.6];\n    var damping = [2.55, 2.48, 1.53, 1.15, 1.01, 1.01, 0.95, 1.02, 0.72, 0.35, 0.29, 0.24];\n    var modes = partials * (hz / 1442);\n    var hit = Mix(SinOsc.ar(modes, partials * 0.011, strengths)) * (t * -39).exp * 0.0025;\n    var air = { WhiteNoise.ar } ! 2;\n    var ring = Mix(modes.collect { |freq, i|\n        var metal = BPF.ar(air, freq, 0.008);\n        var sustain = 1 + ((damping[i] - 1) * (t / dur));\n        metal * strengths[i] * sustain * 0.061\n    });\n    var light = BPF.ar(air, 7020, 0.42) * 0.0037;\n    var halo = BLowPass4.ar(light + ring, 8950, 0.68);\n    var bloom = EnvGen.ar(Env([0, 0.43, 0.96, 0.91, 0.88, 0.74, 0.66, 0],\n        [0.006, 0.084, 0.24, 0.25, 0.23, 0.154, 0.036]), timeScale: dur);\n    var mid = (halo[0] * 0.30 * bloom) + (hit * 0.67);\n    var side = halo[1] * 0.43 * bloom * width;\n    stackOut = [mid + side, mid - side] * amp;\n    OffsetOut.ar(out, shapeNote.(stackOut, dur,\n        [2, 7, 12, 17, 22, 27, 32, 37, 42, 47, 52, 57, 62, 67, 72, 77, 82, 87, 92, 97],\n        [20, 75, 130, 185, 240, 295],\n        [26, 220, 672],\n        [1740, 3100, 5350]));\n}),\n\n// A scooped bore tone meets a falling air jet and a stationary edge.\n// Rows give the group, start and end Hz, bend, vibrato pair, pressure\n// pair, stereo amplitude pair and stereo phase pair in radians.\nSynthDef(\\whistle, { |out=28, amp=1, dur=5.35, hz=1175, seed=843, beat=0.47619, spread=1|\n    var stackOut;\n    var t = Line.ar(0, dur, dur, doneAction: 2);\n    var u = (t / beat).min(1);\n    var w = SinOsc.ar(8.2, [0, pi/2]);\n    var rise = t.min(0.095);\n    var scoop = -208 * (rise - (rise.squared / 0.19));\n    var ease = { |x| var z = x.clip(0, 1); z.squared * (3 - (2 * z)) };\n    var breath = [0.28 + (0.72 * ease.((0.965 - u) / 0.63)),\n        0.58 + (0.42 * u), 0.66 + (0.34 * (6 * u).sin)];\n    var pipes = [\n        [0, 1138.697, 1123.398, -30.1, 0.783, 1.462, -0.634, 0.467, 86.904, 125.821, -2.861, -3.058],\n        [0, 1164.049, 1152.258, 14.273, -0.818, 1.462, 0.455, -0.832, 71.488, 102.225, 1.694, 1.329],\n        [0, 1162.939, 1160.229, -30.1, -0.139, 1.227, -0.292, 0.801, 75.35, 103.799, -1.749, -2.151],\n        [0, 1180.458, 1169.159, -17.831, 0.201, 0.934, 0.086, 0.832, 117.97, 129.498, 3.007, 2.589],\n        [0, 1185.314, 1205.936, 29.135, 0.271, 1.462, -0.222, -0.185, 100.166, 98.414, 1.569, 1.022],\n        [0, 1208.798, 1218.495, 30.1, 1.462, 0.19, 0.436, -0.832, 61.392, 64.903, 2.106, 1.788],\n        [0, 1244.841, 1231.944, 20.8, -0.248, -1.462, 0.832, -0.523, 57.271, 47.861, 2.901, 2.666],\n        [1, 1780.128, 1247.088, -3.011, -0.456, -1.352, 0.832, -0.832, 116.287, 94.632, -1.485, -1.408],\n        [1, 1780.369, 1272.395, -17.262, 0.378, -1.092, -0.109, -0.832, 153.126, 140.394, -2.745, -2.575],\n        [1, 1795.601, 1281.883, -1.823, -0.087, 1.284, 0.615, -0.108, 153.08, 130.805, 3.053, -2.993],\n        [1, 1832.53, 1316.516, 11.389, -1.17, 1.462, -0.245, 0.067, 82.912, 78.908, -2.662, -2.51],\n        [2, 1733.496, 1712.169, 3.423, 0.758, 1.462, -0.832, -0.768, 59.526, 47.341, 1.607, 1.873]\n    ];\n    var body = Mix(pipes.collect { |p|\n        var bend = p[3] * (u - 1) * (u - 0.5);\n        var cycles = t * (p[1] + (0.5 * u * (p[2] - p[1])) + bend);\n        var phase = (cycles + if(p[0] == 0, scoop, 0)) * (hz * 2pi / 1175)\n            + (p[4] * w[0]) + (p[5] * w[1]);\n        var pressure = ((p[6] * w[0]) + (p[7] * w[1])).exp;\n        (phase + [p[10], p[11]]).cos * [p[8], p[9]] * pressure * breath[p[0]]\n    });\n    var noise, air, tone, echoes, center, side, fade;\n\n    RandID.ir(\\stream.ir(0));\n    RandSeed.ir(1, seed);\n    noise = WhiteNoise.ar + ({ WhiteNoise.ar } ! 2 * 0.41);\n    air = BPF.ar(noise, hz, 1/14.1, 1.06)\n        + BPF.ar(noise, Line.kr(1870, 1322, beat), 1/15.9, 0.84)\n        + BPF.ar(noise, 1820, 1/2.67, 0.25);\n    tone = body * 0.000112 * ease.(u / 0.125) * ease.((1 - u) / 0.238);\n    tone = tone + (LPF.ar(LPF.ar(air, 2170), 2220) * 0.524\n        * ease.(u / 0.102) * ease.((1 - u) / 0.426));\n    echoes = CombN.ar(tone, 1, beat, beat * 12.9);\n    tone = tone + (echoes * 0.7);\n    center = (tone[0] + tone[1]) * 0.5;\n    side = (tone[0] - tone[1]) * 0.5 * spread * (-0.104 * t).exp;\n    fade = ((dur - t) / 0.073).min(1);\n    stackOut = fxStage.(center, side, fade, dur, [480, 820, 1080, 1210, 1390, 1580, 1750, 2100, 2700, 3430, 4600], [\n        [4.811, 0.807, -3.572, 1.235, 1.451, -2.28, -1.293, 2.486, -0.561, -4.747, -0.113]\n    ], [\n        [7.338, 1.359, 1.635, 2.798, 4.319, 4.256, 3.827, 2.071, -0.128]\n    ], 0) * amp;\n    OffsetOut.ar(out, shapeNote.(stackOut, dur,\n        [2, 7, 12, 17, 22, 27, 32, 37, 42, 47, 52, 57, 62, 67, 72, 77, 82, 87, 92, 97, 102, 107, 112, 117, 122, 127, 132, 153, 241, 329, 417, 505, 593, 681, 769, 857, 945, 1033, 1120, 1401, 1682, 1963, 2244, 2525, 2806, 3087, 3368, 3649, 3930, 4211, 4492, 4773, 5054],\n        [20, 75, 130, 185, 240, 295, 350, 405, 460, 515, 570, 625, 680, 735, 790, 845, 900, 1011, 1380, 1749, 2118, 2487, 2856, 3225, 3594, 3963, 4332, 4701, 5070],\n        [48, 151, 323, 615, 955, 1390, 2010, 2990, 3560, 4210, 4800, 5260],\n        [765, 1150, 1470, 1790, 2250, 3120]));\n}),\n\n// Each note can add tuned body resonances. A partial has a peak and\n// damping in frames, pitch ratio, stereo gains and stereo start phases.\nSynthDef(\\partialStack, { |out=0, amp=1, root=1, dur=0.1, offset=0, frames=4410, hold=4410|\n    var time = Line.ar(0, frames, dur, doneAction: 2);\n    var age = time + offset;\n    var gate = (age / 45).min(1) * ((hold - age) / 175).clip(0, 1);\n    var modes = \\poles.ir([0,1,1,0,0,0,0].dup(8).flat).clump(7);\n    var tone = Mix(modes.collect { |p|\n        var distance = (time - p[0]) / p[1];\n        var amplitude = (distance.squared * -0.5).exp;\n        SinOsc.ar(root * p[2], [p[5], p[6]], [p[3], p[4]]) * amplitude\n    });\n    OffsetOut.ar(out, tone * (gate * amp));\n}),\n\n// One common set of metal resonances across all open strokes.\nSynthDef(\\hatStack, { |out=10, amp=1, dur=0.1, offset=0, frames=4410|\n    var time = Line.ar(0, frames, dur, doneAction: 2);\n    var gate = ((9799.02 - (time + offset)) / 396.9).clip(0, 1);\n    var modes = \\poles.ir([0,1,1,0,0].dup(16).flat).clump(5);\n    var plate = Mix(modes.collect { |p|\n        var distance = (time - p[0]) / p[1];\n        SinOsc.ar(p[2], p[4], p[3]) * (distance.squared * -0.5).exp\n    });\n    OffsetOut.ar(out, (plate * (gate * amp)) ! 2);\n}),\n\n// Keep independent buses even during a stereo bounce. The same linked\n// gain protects the sum and the possible peaks when a layer is muted.\nSynthDef(\\master, {\n    var pairs = In.ar(0, 32).clump(2);\n    var mix = Mix(pairs), magnitude = Mix(pairs.collect(_.abs));\n    var worst = (magnitude + mix.abs) * 0.5;\n    var peak = mix.abs.max(worst * 0.94);\n    var gain = 0.92 / LagUD.ar(peak[0].max(peak[1]), 0, 0.003).max(0.92);\n    var channels = if(compile, { pairs.flat }, { mix });\n    ReplaceOut.ar(0, channels * gain);\n})\n];\n\ndefs.do { |def|\n    events.add([0.0, [\\d_recv, def.asBytes]]);\n};\nevents.add([0.01, [\\s_new, \\master, -1, 1, 1]]);\n\n// Launch the selected attack on the brass bus. Pitch, dynamics and\n// mute remain linked to the parent patch.\naddStrike = { |time, bus, note|\n    var first = defs.detect { |def| def.name == \\brassLip }.allControlNames\n        .detect { |control| control.name == \\modes }.index;\n    strikes[note[\\strike].asInteger - 1].clump(60).do { |layer|\n        var args = [\\s_new, \\brassLip, -1, 0, 1, \\out, bus, \\amp, note[\\amp],\n            \\freq, note[\\freq], \\dur, 0.144, \\closeAt, note[\\closeAt] ? 5];\n        layer.do { |v, index| args = args.add(first + index).add(v) };\n        events.add([time, args]);\n    };\n};\n\n// Columns in partials.tsv are bank ID, offset and length in frames,\n// then groups of oscillator parameters. Bank zero belongs to the hat.\n// Restrict each group to the part of the envelope that actually sounds.\nbanks = Dictionary.new;\nFile.readAllString(folder +/+ \"partials.tsv\").split($\\n).do { |line|\n    if(line.size > 0, {\n        var row = line.split($\\t).collect(_.asFloat);\n        var id = row[0].asInteger;\n        banks[id] = (banks[id] ? List.new).add(row);\n    });\n};\naddBank = { |time, bus, note, metal|\n    var id = if(metal, { 0 }, { note[\\bank].asInteger });\n    var name = if(metal, { \\hatStack }, { \\partialStack });\n    var first = defs.detect { |def| def.name == name }.allControlNames\n        .detect { |control| control.name == \\poles }.index;\n    var level = note[\\amp] ? 1;\n    banks[id].do { |row, index|\n        var offset = row[1], frames = row[2];\n        var msg = [\\s_new, name, -1, 0, 1, \\out, bus, \\frames, frames,\n            \\dur, (frames + 0.01) / 44100, \\offset, offset];\n        if(metal, {\n            var color = note[(\"ring\" ++ index).asSymbol] ? 1;\n            msg = msg.add(\\amp).add(level * note[\\metalGain] * color);\n        }, {\n            msg = msg ++ [\\amp, level, \\root, note[\\freq] ? note[\\hz] ? 1,\n                \\hold, note[\\bankDur] * 44100];\n        });\n        (row.size - 3).do { |j| msg = msg.add(first + j).add(row[j + 3]) };\n        events.add([time + (offset / 44100), msg]);\n    };\n};\n\n// Each score row is instrument, beat, then named controls in pairs.\n// Room sends have their own duration and share the originating stereo bus.\naddNote = { |fields|\n    var name = fields[0].asSymbol, beat = fields[1].asFloat;\n    var start = origin + (beat * 60 / tempo);\n    var out = parts.indexOf(name) * 2;\n    var message = [\\s_new, name, -1, 0, 1, \\out, out];\n    var settings = IdentityDictionary.new;\n    fields.drop(2).pairsDo { |key, value|\n        var param = key.asSymbol;\n        settings[param] = value.asFloat;\n        if(#[roomGain, roomTime, roomStream, bank, bankDur, metalGain].includes(param).not\n            and: { key.beginsWith(\"ring\").not or: { param == \\ringTime } }, {\n            message = message.add(param).add(value.asFloat);\n        });\n    };\n    events.add([start, message]);\n    if(settings[\\bank].notNil, { addBank.(start, out, settings, false) });\n    if(settings[\\metalGain].notNil, { addBank.(start, out, settings, true) });\n    if((settings[\\strike] ? 0) > 0, { addStrike.(start, out, settings) });\n    if(settings[\\roomTime].notNil, {\n        events.add([start, [\\s_new, \\hornRoom, -1, 0, 1, \\out, out,\n            \\amp, settings[\\amp] * settings[\\roomGain], \\freq, settings[\\freq],\n            \\dur, settings[\\roomTime], \\stream, settings[\\roomStream],\n            \\width, 0.64, \\seed, 7851]]);\n    });\n};\n// Brass articulations in pitch order. Each five values specify peak time and\n// damping in milliseconds, frequency ratio, level and starting phase in radians.\nstrikes = [\n    // Articulation 1\n    #[\n        93.5892208, 0.820108879, 0.629964374, 0.0289568821, -3.05924923, 108.20464, 0.240139467, 0.681267684, 0.0810302828, 0.114798343, 127.182692, 3.07874911, 0.750303989, 0.0852451926, 2.39923892,\n        41.8885693, 1.15958944, 0.828218796, 0.0963755205, 1.88920312, 49.8618959, 1.23701244, 0.882219255, 0.186459538, 1.50083306, 103.405141, 50.4706963, 0.945174688, 0.055834083, -2.08119068,\n        69.6141226, 33.8379597, 1.03323617, 0.137004508, 0.959836775, 55.5654389, 0.988738084, 1.0511174, 0.164941724, 0.604072954, 123.71008, 40.7835892, 1.11126304, 0.0614502142, -2.38799071,\n        137.46971, 2.76136537, 1.16465521, 0.0380605494, -1.7041186, 75.5866434, 0.252900469, 1.31627101, 0.0284371359, 2.83466485, 156.897081, 11.9138116, 1.32848755, 0.0167758809, 1.90334194,\n        156.86864, 11.8127725, 1.33136242, 0.0169773051, 1.80568864, 156.837867, 11.7136251, 1.33513817, 0.0172601505, 1.67560613, 156.816762, 11.6565829, 1.33623396, 0.0174661624, 1.64284439,\n        34.5810117, 19.4953973, 1.38209988, 0.0676405377, -2.14739057, 33.2148782, 0.775358936, 1.73455794, 0.133685802, -2.42351172, 34.6549974, 0.530914491, 1.83178427, 0.296581353, -1.3050941,\n        74.2175895, 3.29056643, 1.93021727, 0.0535449661, 1.6970897, 69.6073805, 32.5420094, 2.10475238, 0.0728352841, 1.09957069, 47.3788186, 0.904348954, 2.2956801, 0.026214594, -2.0530226,\n        10.2497816, 1.15716687, 2.32178446, 0.0733684466, 0.503625107, 86.7310199, 29.3848809, 2.32692592, 0.0348112783, -0.52576941, 137.314564, 3.21681296, 2.47233741, 0.0386945393, -0.862681906,\n        149.226112, 3.76997474, 2.57549247, 0.0258253078, 0.237022218, 96.092127, 0.388769043, 2.8068003, 0.0676219636, -2.11780854, 17.2779267, 0.214285714, 2.83481163, 0.00702178028, 1.18129605,\n        111.904808, 0.579063309, 2.87380986, 0.43200202, -1.94245441, 145.298307, 4.08129462, 2.88537764, 0.022970871, -1.95051437, 25.3437473, 13.6582694, 2.99682401, 0.010625966, -2.09265681,\n        37.9726344, 2.62099944, 3.67019684, 0.0735319695, -0.0208731698, 160.261675, 1.42351431, 4.36604167, 0.0123895045, 2.67627544, 76.5537962, 0.293542087, 4.36776184, 0.204547033, -2.50367658,\n        9.12339651, 0.539596098, 4.60064471, 0.00664306934, -0.771317636, 84.3077995, 2.37010245, 4.73376512, 0.120295908, -3.07148573, 134.807104, 7.69205377, 5.00880814, 0.027375649, -2.4034221,\n        160.732288, 5.61734081, 5.12926488, 0.00372363949, -0.179442756, 160.772056, 5.63842811, 5.1883471, 0.00379394746, -2.53276679, 160.729687, 7.0507027, 5.24972442, 0.00395753172, 1.38540985,\n        160.720592, 7.70176805, 5.29464031, 0.00404055298, -0.365243161, 160.845476, 6.32069312, 5.3563691, 0.00398485904, -2.89812781, 108.968938, 4.481459, 5.41490265, 0.0607462636, -0.357806711,\n        138.876943, 1.32161829, 5.93175138, 0.0853953987, -1.41526583, 114.693133, 0.614830554, 6.28526369, 0.0717849367, 2.13039743, 6.07668632, 2.89884994, 6.59820764, 0.000507221378, -1.26120314,\n        29.3087868, 2.41515403, 6.76690613, 0.00667785336, 0.007348636, 126.940511, 10.9965898, 6.96495805, 0.00495845553, -2.50445612, 36.1845732, 0.654082594, 7.03241834, 0.162674236, -1.23632591,\n        152.024238, 6.33885553, 7.09231613, 0.00175568014, -1.72055518, 152.493701, 4.42443841, 7.80099705, 0.00161132125, 2.81384217, 152.496597, 4.42496309, 7.8022814, 0.00162331002, 2.76392876,\n        152.499808, 4.42425752, 7.80346934, 0.00163575176, 2.7167612, 60.9712346, 1.75616801, 7.90822553, 0.171951817, -0.188451679, 19.5107066, 3.84877653, 8.39968719, 0.000506827237, 2.38221158,\n        52.6228717, 0.230705494, 8.46836057, 0.0282397679, -2.33962539, 104.870664, 2.48402004, 8.76608613, 0.0299840242, 0.15229951, 86.6362041, 1.77939064, 8.79310408, 0.0953684108, 0.578780549,\n        130.793124, 5.23077716, 9.69463875, 0.0149276822, -1.84815609, 79.918752, 2.17893447, 10.4987603, 0.0176139886, 2.93909248, 68.4504387, 2.26828501, 10.869668, 0.0059032472, 2.00350531,\n        118.74051, 0.823637045, 12.2229039, 0.00515516179, 0.492745157, 51.1898336, 0.559258559, 12.897462, 0.0705081981, 0.34349221, 158.743266, 2.0664008, 13.3543459, 0.00401637981, -0.592090607,\n        92.0874605, 0.572982203, 13.433299, 0.0101326556, -1.32468176, 158.767582, 0.94053842, 13.5358623, 0.00429211315, -1.26165425, 143.529707, 1.90320056, 14.0989696, 0.00359055239, -2.04351016,\n        102.271433, 0.521118337, 15.1077798, 0.0561612289, 0.817088033, 97.4238781, 3.34247282, 15.1994067, 0.00334507176, 2.41526939, 130.520189, 3.93576527, 15.2082226, 0.00883886355, -1.24642002,\n        14.9595145, 0.72241192, 15.3091364, 0.00127129294, -0.36004533, 144.234475, 1.09240393, 15.3595989, 0.0026042698, 2.10508253, 60.4664752, 0.214285714, 15.589158, 0.148555474, -0.123540555,\n        158.446937, 0.649443988, 15.6604411, 0.00721640445, -2.33211726, 86.771881, 1.01971126, 17.1639699, 0.0177765521, 2.11600954, 134.963356, 3.50220328, 17.2643235, 0.0107689491, 0.165184127,\n        55.7523095, 1.0893438, 17.5162375, 0.0345428839, 1.19221526, 43.7119853, 0.875927345, 18.0166955, 0.00224765503, 0.848875793, 62.6509414, 4.33848783, 19.0590751, 0.0055377726, 1.26041907,\n        26.3319224, 0.416960328, 19.1164422, 0.00331484784, 3.00596872, 124.19551, 1.56139791, 19.2902422, 0.00122789273, -2.96108867, 65.2055832, 3.04473647, 20.3916299, 0.000971258131, 2.3668016,\n        140.979073, 0.214285714, 20.7680047, 0.0156252873, -1.78066554, 127.394244, 0.528525074, 21.5958533, 0.012993596, 2.50187343, 81.8453643, 1.65627301, 21.8827846, 0.0232635907, 1.81867949,\n        78.97865, 1.1698316, 22.1881777, 0.00529563568, 0.294085653, 21.9247278, 3.9067186, 22.4985581, 0.00103842746, 0.414166913, 110.277986, 0.840380914, 22.5610184, 0.00834550139, 0.878218519,\n        85.9281224, 0.238759258, 22.699716, 0.13025783, 2.072872, 69.7332552, 24.8375444, 22.8116568, 0.000803223068, -3.01851193, 30.147568, 0.698337804, 22.8916465, 0.000889631314, 0.0542505339,\n        98.7695404, 1.97891972, 22.9850068, 0.00239639336, 3.00990701, 139.281353, 1.60958715, 22.998324, 0.00444883779, -1.86093972, 130.588925, 28.2157443, 23.6978013, 0.000901719802, 1.27803112,\n        72.0227528, 0.32198333, 24.026935, 0.00951003709, -0.104343559, 0.000620440803, 43.1386372, 24.3661671, 0.000237207475, -0.120585382, 69.7060102, 42.4805064, 24.7822297, 0.000768499105, 2.81742634,\n        134.931259, 6.419385, 26.9820782, 0.00209244495, -1.21417481, 34.8384617, 7.95469106, 27.4879316, 0.00182948054, 2.41353536, 112.979521, 0.352556699, 27.633479, 0.0223124646, -2.58424043,\n        53.2705577, 0.214285714, 28.0182524, 0.0129863078, -0.904730053, 115.439892, 1.08788063, 29.4107186, 0.00183343084, -1.59477291, 62.8450243, 4.09082702, 29.4135328, 0.00239800074, -1.61783272,\n        28.1168775, 0.529148739, 29.6547622, 0.00265446017, -1.90271141, 78.3224812, 3.95544418, 29.9224748, 0.00544802082, 1.32999556, 134.962212, 6.88849599, 30.2308365, 0.000968382214, -1.6577031,\n        77.6071287, 0.226760359, 30.932085, 0.00835870447, 2.30337696, 107.20494, 0.255049191, 31.2596213, 0.0296731911, -0.315195641, 104.154695, 0.268014637, 31.3567165, 0.00495845318, -0.408564768,\n        60.2460285, 0.297216816, 31.3757721, 0.13371258, -0.695778226, 34.4885157, 0.435233777, 32.044428, 0.0664334249, 0.125234823, 95.7953769, 12.7617828, 32.0836165, 0.000867259903, -1.73905483,\n        69.6144579, 0.464733326, 32.196479, 0.00128313257, -1.61137605, 111.893365, 0.352825199, 32.9509865, 0.0217013715, -0.387110042, 137.225991, 3.18500807, 33.7719616, 0.00105384925, 0.0306839251,\n        47.9752605, 0.289694882, 34.4244048, 0.00601471872, 0.029026239, 46.6661702, 0.399961148, 34.5126386, 0.00409702773, 1.43631336, 43.5342542, 3.09171956, 34.6052831, 0.000408348534, 2.46172559,\n        104.509977, 14.9454351, 34.6606365, 0.000336349028, 2.78888896, 86.5295992, 1.2628854, 35.0018639, 0.00769859483, 2.24002966, 124.225928, 0.607555302, 35.5238537, 0.00169108273, -1.33832782,\n        39.1933936, 0.22997675, 35.9724459, 0.00798324465, 0.818753883, 24.8180548, 0.720347929, 36.0959297, 0.0101101256, -1.41385112, 20.7404963, 7.09480248, 36.8557117, 0.000548873803, -0.466969995,\n        56.7573161, 1.20804231, 38.0371334, 0.00140081197, -1.83265133, 95.7503686, 8.71633402, 38.0628049, 0.000355728607, -2.80766998, 65.2852115, 0.623560081, 38.44576, 0.00307382283, -1.96699094,\n        74.993602, 0.23459272, 38.750838, 0.00629183434, -0.0705974691, 50.1029253, 0.228571429, 38.8218282, 0.00239382332, -1.53094343, 121.357046, 0.606455228, 39.2325034, 0.00293380278, 1.52928358,\n        134.898778, 0.996006023, 39.5100256, 0.0013870898, 0.320533715, 11.4373223, 0.239107074, 39.6999771, 0.0067910081, -2.38040301, 108.827813, 2.60184701, 40.0153539, 0.00260113534, -0.433602749,\n        13.2199773, 0.993518022, 40.041882, 0.00183041305, -1.00341757, 16.2387482, 0.911820162, 40.0793379, 0.00620927022, 2.48450396, 134.980226, 3.03908217, 41.0404021, 0.00106145098, -0.406601044,\n        87.0594452, 16.4243683, 41.3633691, 0.00101598651, -2.06456998, 54.7075158, 0.738033324, 41.4737805, 0.0089178101, -1.25801608, 40.9343408, 0.550010838, 42.3011578, 0.00589490729, 2.7615076,\n        51.3807381, 0.665929593, 43.3704377, 0.00570728208, -0.427320515, 29.3811835, 1.08866037, 43.7539038, 0.00410862244, 1.6570321, 65.2275474, 3.96550348, 43.9804156, 0.00317468122, 2.55828813,\n        35.6570489, 0.953862143, 44.3967013, 0.00185532168, -2.31277159, 91.1850328, 4.92688169, 44.5080672, 0.0013677831, -1.58552686, 80.7115674, 0.593825314, 44.8024551, 0.00814183717, 1.44358409,\n        15.3190465, 3.16862715, 45.3703221, 0.00561349046, -2.26741018, 108.887628, 0.214285714, 45.8345327, 0.00428850244, 0.489800838, 115.363374, 0.500502156, 46.4267414, 0.00158254277, -0.808818573,\n        93.5273788, 1.32722659, 47.2152898, 0.00104667155, 2.15446778, 71.7772792, 3.40741679, 47.683273, 0.00136587801, -0.840171197, 63.0965189, 1.69212992, 48.6361668, 0.00197354344, 2.5591961,\n        137.161013, 1.83152594, 48.7218579, 0.00152511122, 1.69733216, 98.6314523, 0.515375035, 48.9009111, 0.00152994408, -0.928711178, 19.8009576, 5.36168434, 51.5188312, 0.0066169798, 2.17559844,\n        17.4646608, 3.79855539, 51.8380633, 0.00541954783, -2.24527187, 27.7588685, 0.92231397, 51.934107, 0.00878371598, 2.87177306, 119.139603, 0.447066776, 52.456107, 0.00128915455, 1.01095138,\n        126.228295, 0.214285714, 52.7917917, 0.00999709531, -2.71688008, 10.3943557, 0.727463739, 52.8034981, 0.0062161282, 2.34560958, 36.7978965, 2.65749812, 53.3162296, 0.00249756327, 2.36913029,\n        76.5448887, 0.263142258, 54.9585017, 0.0125012552, -2.77196361, 17.5736556, 4.981371, 56.2577489, 0.00356356276, -2.46386731, 102.296979, 0.593599098, 56.3046491, 0.00388951854, 1.58605417,\n        89.079499, 2.83657303, 56.9692984, 0.000972817749, -2.54544434, 23.5295869, 0.471428504, 58.4293984, 0.0309392389, 0.227383967, 60.0293029, 0.214285714, 58.9571638, 0.0560502344, 2.72673562,\n        83.4244543, 3.63447553, 59.0350603, 0.00118162223, -0.117336222, 60.9698256, 6.31217225, 59.5592758, 0.000703821835, 2.9184947, 79.2841549, 0.315205647, 59.9318809, 0.00741495969, -3.09143771,\n        113.209393, 7.09797152, 60.0314891, 0.00150557546, 1.89830811, 52.2376166, 32.9248795, 60.083151, 0.00081734027, 2.30529169, 93.2302762, 0.585540263, 60.227681, 0.00425882649, 2.82476779,\n        87.066125, 25.6773948, 61.3533619, 0.00102688142, -0.454117023, 67.02265, 0.53066768, 61.3544864, 0.00805118385, -2.88187018, 41.9429136, 1.99794473, 61.4010566, 0.00235050097, 2.91851991,\n        0.0168133254, 51.7006803, 62.0271292, 0.0003735165, -2.03869468, 72.6796458, 0.22036177, 62.6359277, 0.00401222252, -1.41803182, 13.2171608, 3.78838403, 62.74626, 0.00261682549, 0.416373878,\n        95.6261561, 3.10784004, 64.2409066, 0.000995561147, 2.53141888, 110.110209, 0.251654308, 64.3421817, 0.00353682289, -1.35761322, 52.2809391, 3.80269067, 65.3799793, 0.00507249015, 2.16402888,\n        43.914042, 0.271365234, 65.7457833, 0.00698111566, -3.13874432, 121.943621, 0.627892104, 65.9048855, 0.00439485483, 1.09695915, 47.4093791, 0.364060942, 66.0858191, 0.00392457323, -1.57179116,\n        127.212444, 0.449791745, 66.5109192, 0.00353350603, 2.38181835, 4.33528577, 4.13371312, 66.647349, 0.000293952188, -1.92074707, 34.2329735, 0.239970445, 67.015781, 0.0395863456, -0.149226151,\n        137.160716, 2.71256632, 67.268225, 0.000881690735, -2.59307233, 17.4738069, 4.01474318, 67.6149378, 0.0110494952, -0.615964705, 28.7277178, 0.31116634, 68.1002258, 0.0163201505, -0.113028925,\n        31.7620858, 0.248343219, 68.4797065, 0.00739073971, 1.06701015, 111.853343, 1.16920062, 69.2883215, 0.00122370218, 1.46321911, 69.6601812, 31.4723653, 69.3294933, 0.0016592118, 3.0794413,\n        85.8062833, 1.37301651, 69.3657297, 0.00579703843, -0.891351793, 0.00826494257, 25.3659763, 70.1399395, 0.000820065083, -0.852972427, 120.901856, 0.471853344, 70.8701367, 0.00254931391, -1.94949537,\n        23.7837872, 0.708431, 71.7347354, 0.0347678598, 2.45375039, 8.70282681, 3.675886, 72.6163404, 0.00327365104, -0.844494013, 41.252117, 1.48474335, 72.6401987, 0.0096118834, 2.91656609,\n        117.939391, 0.843240509, 72.746974, 0.00244365028, -3.08463286, 91.4306105, 6.75765047, 72.9629041, 0.0023278964, -2.84050178, 34.8266149, 17.0096903, 73.1665485, 0.00601027296, 1.47623566,\n        52.2174763, 0.909586455, 73.9369885, 0.0065313631, -2.13510189, 54.5154916, 1.70312523, 74.0357604, 0.00841161919, 0.149672629, 10.902867, 1.75281044, 74.2851277, 0.00492811244, -1.13047724,\n        31.5337672, 0.978298631, 74.3441396, 0.014632758, 2.95016454, 16.3845649, 0.422854315, 74.5588485, 0.0288161552, -0.371466051, 80.6050311, 2.34811481, 74.6141317, 0.00484923089, 1.57034622,\n        26.5156106, 0.277657331, 74.668515, 0.00991901799, 2.48570995, 111.078626, 4.53602208, 74.6989463, 0.00234255974, 0.778068321, 107.165944, 0.48654252, 75.1732744, 0.00427558611, -1.6959783,\n        63.4803764, 0.406223067, 75.2477867, 0.0047285433, -1.09122409, 21.7777816, 6.85245481, 75.3312813, 0.00372347391, -1.15609118, 85.7140654, 0.22670651, 76.4544271, 0.0084689877, 2.32255955,\n        100.127512, 16.9542784, 76.9578445, 0.000781369036, -0.224596404, 47.8265016, 0.811548965, 77.4041792, 0.00384293395, 1.3352411, 69.6362557, 13.7395109, 77.8284033, 0.00147490131, -1.01615667,\n        65.7892008, 0.638156411, 78.1534768, 0.00334796215, -2.11761894, 20.7115046, 2.36152602, 78.205823, 0.000750029914, -2.38912061, 72.1410154, 1.02718252, 78.5253477, 0.00547163696, 3.11986203,\n        68.5075566, 0.821165686, 79.6466419, 0.00191770656, -1.5863512, 44.7502406, 1.51984532, 79.6483545, 0.00488012191, 3.01521362, 75.4973857, 0.408924432, 80.0886501, 0.00156257145, -0.509528637,\n        37.9319973, 1.65826118, 80.3448961, 0.00269859945, 0.786332869, 95.950126, 0.83064037, 80.8755035, 0.00177790293, 3.14051991, 13.0477087, 2.04382571, 82.0055429, 0.00541222585, -1.67017352,\n        57.7307126, 1.75315938, 83.0351863, 0.00139188736, 0.503147692, 102.364342, 2.21087173, 83.5428839, 0.000492568126, 1.54176252, 17.4202275, 33.0884354, 86.3099982, 0.000181066043, -0.845426821,\n        71.7612569, 1.05547201, 87.0814539, 0.00152947238, 0.949668483, 80.6101066, 0.610774494, 87.1332871, 0.00121614247, -0.238547341, 11.9959909, 0.353395215, 87.5511294, 0.00248301502, 2.61139248,\n        17.3793265, 4.33551512, 87.5887523, 0.00170537066, 2.99354871, 69.6545493, 37.6920194, 87.797832, 0.000221384684, -1.50826004, 90.3478428, 3.11559531, 88.8433143, 0.000456863159, -0.283775988,\n        34.8163616, 33.7812934, 89.5823782, 0.000433216246, -1.45437265, 17.4035534, 6.16139205, 91.7588782, 0.00177526109, -2.0015752, 0.000135091088, 0.737130861, 92.7705356, 0.00161723929, 1.99116957,\n        36.9876378, 5.1000144, 93.1007936, 0.000796393937, -1.11585048, 0.0246185356, 36.6654186, 93.3998726, 0.000477361477, -1.87279389, 100.12259, 6.70640707, 94.1550087, 0.000171517409, 2.3921443,\n        17.4394452, 27.1532098, 94.7803156, 0.000552401648, -0.831343162, 0.0104325627, 42.4463418, 96.1334296, 0.000288949821, -0.12993821, 34.8267183, 23.9259116, 97.4965174, 0.000291849626, -0.314729051,\n        52.2434606, 10.3297921, 98.477373, 0.000371077984, -2.57536876, 26.1118909, 11.4946152, 99.1690151, 0.000711236934, -0.108333586, 62.0180198, 0.274289205, 101.810492, 0.00251529118, 1.75307472,\n        69.7001706, 4.43977931, 101.813778, 0.000257403541, 2.07303802, 43.6064511, 2.26021516, 103.414548, 0.000319061152, -0.748030875, 17.43334, 1.12442038, 104.022391, 0.00146001034, 0.407464169,\n        69.6569247, 4.97298064, 106.391696, 0.000179422492, 2.41558351, 52.2479685, 14.0703388, 107.896883, 0.000283945713, 2.73198509, 53.2610379, 2.06278616, 107.92767, 0.000449348155, -0.819059436,\n        23.8783545, 1.22485547, 113.333607, 0.000627582352, -1.89710889, 60.0365026, 0.214285714, 113.656565, 0.0242570171, -1.91325549, 15.2674992, 3.16099872, 114.069397, 0.000418986563, -2.3786612,\n        66.4229738, 1.74511428, 119.212506, 0.000275017235, 0.729395072, 33.5940096, 0.316429231, 127.196817, 0.00109626623, 1.85418177, 34.1558712, 0.214285714, 127.358403, 0.00444552798, -1.06670927,\n        26.1260988, 5.69088772, 127.425228, 0.000154336583, -2.05310087, 62.01663, 1.04445456, 130.779874, 0.000601432964, -1.40137796, 85.6807839, 0.214285714, 131.37677, 0.0011609422, -0.557938104,\n        60.9557675, 0.214285714, 134.729398, 0.00461428676, -1.05598618, 58.3510764, 0.568251184, 137.322491, 0.000488161729, -0.0244843786, 59.938258, 0.214285714, 164.463154, 0.00815929701, -0.507168255\n    ],\n    // Articulation 2\n    #[\n        66.5162039, 2.05975056, 0.209733507, 0.0627864166, 2.59700258, 36.2150828, 0.385016364, 0.218730851, 0.0430957648, 2.51248584, 3.2652626, 10.6892243, 0.248345425, 0.0506451702, -0.0955972057,\n        74.5074954, 43.8132911, 0.295932077, 0.0291214103, 2.98844166, 34.9936312, 28.8524153, 0.307939374, 0.0778000586, 0.405016007, 141.361362, 0.298333698, 0.33735437, 0.0712501536, -1.79212038,\n        74.1206075, 1.02491493, 0.506651457, 0.114316305, 1.15824075, 95.5563254, 3.32701063, 0.810066087, 0.00793870867, 1.81561519, 140.380983, 0.404432249, 0.876043484, 0.0919653962, 2.95806256,\n        25.7744874, 10.3361598, 0.950496756, 0.0481125186, -0.680610839, 69.6698303, 50.9135776, 1.00783775, 0.0426915171, -2.70082163, 118.821585, 6.89362604, 1.0143161, 0.0126596313, 1.83569382,\n        161.081888, 0.535965637, 1.06563392, 0.0317982114, 2.07821434, 93.2495777, 0.657700432, 1.10765222, 0.0207824627, -0.47736455, 15.0486101, 3.14722547, 1.1220655, 0.0594312796, 0.769892775,\n        20.4535747, 0.651917142, 1.1396236, 0.152351414, -0.39544522, 60.7764812, 0.510679747, 1.25623974, 0.0842080165, -2.21960539, 83.3366233, 1.38559999, 1.34159434, 0.0357520202, -2.06149016,\n        35.0254082, 10.9067484, 1.47580577, 0.0140825034, 2.71126422, 136.528523, 1.19096149, 1.54162527, 0.0289731052, -0.711887565, 148.42326, 0.940323521, 1.73071376, 0.0214110786, 0.0847014951,\n        148.453925, 0.949472198, 1.7561147, 0.0214651293, -2.72559149, 122.426847, 11.1981354, 1.82416646, 0.0106070251, -1.76411282, 42.7080146, 0.425522121, 1.86807561, 0.0969685568, -1.10716651,\n        60.9920944, 36.0623622, 1.87782123, 0.0110308692, -1.87446661, 45.6213536, 0.643520485, 1.91556702, 0.0400161975, 2.14982066, 139.533414, 17.5814196, 1.99881478, 0.0283416225, 1.76968568,\n        69.6493055, 49.73036, 2.00547425, 0.0902940399, 2.37136083, 58.3791674, 1.11229201, 2.0564603, 0.0146182772, -2.22742303, 56.0218044, 0.294933401, 2.12847279, 0.0401905588, 0.921471836,\n        34.8653878, 31.2389549, 2.13313801, 0.0591613867, -1.63833867, 157.699538, 1.0611004, 2.29393058, 0.0199046569, 0.159561392, 0.00144506765, 7.10625371, 2.35595154, 0.0208253604, -0.640621611,\n        133.27913, 0.907634252, 2.38145569, 0.0413144008, 2.90951297, 157.88471, 0.985973548, 2.38601015, 0.0221016055, 1.95313477, 67.9271382, 0.386315082, 2.43255217, 0.0565315323, 2.22378918,\n        53.9604939, 1.0515328, 2.43467424, 0.0237786736, 0.14674278, 157.791616, 1.25895959, 2.45245505, 0.0225583243, 0.641482975, 148.578403, 1.29641132, 2.64524868, 0.0216313396, 1.24373567,\n        121.85373, 51.7006803, 2.68936973, 0.00251478939, -1.39575546, 121.963524, 42.836545, 2.97461243, 0.0201097383, 0.737159493, 69.6678189, 49.2849447, 2.98399462, 0.0318692865, 0.448807595,\n        34.8083984, 29.2490157, 3.10151493, 0.0291058966, -3.06031915, 113.610275, 3.2747802, 3.12391814, 0.00853917954, -3.11641875, 157.993157, 0.305240353, 3.18213444, 0.023871954, -1.96233384,\n        8.70777772, 19.6514754, 3.2161692, 0.0066038221, -0.421278069, 127.766329, 0.367037634, 3.33849262, 0.0369888801, -1.29760117, 29.769661, 1.63876393, 3.61432247, 0.0524912674, -2.42616909,\n        33.6585616, 0.477801239, 3.78777893, 0.0388960941, -0.473076843, 149.144636, 1.53938407, 3.89493873, 0.0251552422, 2.49088719, 69.6541541, 27.7521951, 4.00226585, 0.0546168738, -2.49167798,\n        69.6161093, 51.5609972, 4.11810425, 0.00924551586, -0.148308671, 47.1613038, 0.245640079, 4.16727322, 0.0698967977, 1.52277298, 154.437901, 0.260590288, 4.28025418, 0.0501690161, -2.36887332,\n        104.535666, 51.7006803, 4.44115266, 0.00160138751, 0.677524607, 133.609298, 0.43520024, 4.48149956, 0.0630401376, -3.0181851, 29.2288847, 0.228023416, 4.49561626, 0.160515879, -1.74261013,\n        50.82202, 0.355017313, 4.6983428, 0.0544566026, 1.41257274, 135.013415, 1.7851472, 4.77959809, 0.0724691619, -2.75254809, 123.486717, 0.75885362, 4.89443756, 0.0140991297, -0.0935176039,\n        104.540794, 13.7911035, 5.00404416, 0.0363759151, -0.102705654, 69.5963462, 23.8219188, 5.02445807, 0.0275858463, 0.319680448, 130.633034, 14.952965, 5.11160695, 0.0148602413, 2.7908368,\n        99.3582688, 0.70957479, 5.11358784, 0.0312257311, -1.79980232, 144.567575, 0.79799899, 5.12063284, 0.0621329184, -0.0206603899, 125.289198, 0.716485099, 5.18639569, 0.0491914488, 2.7254289,\n        78.3608583, 10.2751777, 5.49237259, 0.000639334154, 0.511557189, 149.254011, 0.681446805, 5.53887972, 0.019625807, -0.00378970239, 12.4679301, 1.11328846, 5.64041241, 0.00714054976, -2.98871713,\n        90.4859166, 1.20186677, 5.70723594, 0.0213375275, -2.43514202, 104.344012, 51.3270944, 5.81483095, 0.00255732126, -1.27926095, 2.67542003, 2.66513771, 5.947611, 0.00231721558, 0.330999074,\n        39.0635496, 2.04518388, 5.98541166, 0.00657664267, -2.6232622, 104.428795, 29.8986431, 5.99004266, 0.0175751676, -0.662660898, 69.6204475, 21.9147909, 6.06101389, 0.0346592408, 2.85794832,\n        37.6414264, 0.214285714, 6.12433868, 0.153629131, 1.40310126, 121.994756, 4.31931927, 6.74335363, 0.00758303628, 1.89914592, 158.004899, 0.235532502, 6.74877173, 0.0405455872, 1.8911381,\n        87.1479113, 21.2461255, 6.98888921, 0.0241741308, 2.88732936, 87.0211394, 14.5895616, 7.00445133, 0.0279560871, -2.15065864, 121.922452, 35.638061, 7.01722704, 0.0121314696, -0.276751885,\n        64.1477458, 0.353955592, 7.15000917, 0.0541273695, -0.633773858, 22.5444729, 4.16707969, 7.19753059, 0.00301805887, -2.22304115, 78.3746377, 28.7624165, 7.5651614, 0.000628133281, -1.14678774,\n        153.447936, 0.670921109, 7.60165584, 0.0159618501, -0.706572952, 153.45525, 0.653618851, 7.61887753, 0.0155968618, -2.70628583, 153.466579, 0.627205121, 7.63904808, 0.015206321, 1.20056063,\n        143.019774, 0.626640816, 7.96897134, 0.0398098924, 0.325092408, 143.183015, 1.07036098, 7.97402185, 0.0228888641, -1.45358809, 104.440848, 12.0629615, 7.97861941, 0.0107656546, -3.09827649,\n        149.282464, 2.27980435, 7.98842892, 0.0254073632, 2.85752005, 69.7040977, 18.4351077, 8.05003687, 0.0145374501, -1.73775436, 128.458135, 1.35746593, 8.10964158, 0.0468376258, -2.72668099,\n        87.0888083, 20.6725971, 8.42195331, 0.00027587222, -0.361660403, 111.420757, 0.792010737, 8.52493968, 0.0107035626, -0.220457515, 17.4507574, 14.8045471, 8.5294272, 0.00110300793, 2.52462253,\n        39.1961498, 5.02239772, 8.69065937, 0.00626786898, 2.08420674, 113.250887, 42.6559735, 8.86372499, 0.00271545712, 1.56083781, 161.148123, 2.80614021, 9.00855857, 0.00755586007, -1.64352534,\n        78.4576686, 9.70245288, 9.01047208, 0.017837851, 2.95788095, 26.1088761, 4.26174671, 9.09082352, 0.0019369285, 1.5811625, 12.5311145, 0.475449601, 9.25328117, 0.00437732525, -1.16261581,\n        2.59818801, 1.27738572, 9.31983831, 0.00131458725, -1.85680518, 144.759966, 0.325563968, 9.3555681, 0.0162383413, 1.00229838, 72.783268, 0.424894538, 9.45579892, 0.0580828917, 1.34167635,\n        94.6438555, 0.738695874, 9.64747607, 0.0133408172, 0.409332378, 148.034812, 3.38893924, 9.77384478, 0.010862273, 1.94382266, 137.05758, 1.05001916, 9.77921656, 0.0325064362, -0.251285706,\n        113.116974, 1.20867698, 9.81487583, 0.00348309385, -2.88200419, 124.176696, 1.43419689, 9.84372002, 0.00730465559, -0.0726351074, 113.209499, 7.30066233, 9.9749553, 0.00651258977, -1.00925729,\n        162.649365, 0.551279492, 9.98115999, 0.0113562527, -2.7056932, 69.7204636, 9.83195535, 9.99728432, 0.0163352794, 1.96563407, 84.6930564, 3.33959097, 10.045336, 0.00684609216, -0.179850866,\n        162.662189, 0.579767913, 10.1930835, 0.0112744701, -2.74650199, 162.694445, 0.64773276, 10.3026855, 0.0106536652, 2.82461307, 143.403941, 0.466379788, 10.3592692, 0.0236397847, -0.0135404821,\n        162.737741, 0.752726716, 10.3874147, 0.00992593586, -1.35867397, 78.3011167, 13.4815422, 10.4828782, 0.00126709183, 0.531023389, 162.781615, 0.934589372, 10.6499566, 0.0107299791, -1.56482249,\n        38.8164134, 1.85740846, 10.8188047, 0.00320005314, -0.630546695, 87.0764525, 17.8841313, 10.9575915, 0.0101489552, 1.96216646, 121.951894, 16.7024738, 11.0945207, 0.00338647983, 0.57624487,\n        131.453481, 0.553115289, 11.1141175, 0.0201079981, -2.68531925, 69.7058158, 8.52453036, 11.2188168, 0.00532060487, -0.662699589, 17.6377844, 7.8585034, 11.2518708, 0.000516565613, 1.88701179,\n        158.885154, 3.9446902, 11.3763435, 0.0143796384, -1.60911531, 61.7846953, 0.236277617, 11.4020971, 0.0185982259, -0.663577713, 69.6798944, 23.1053853, 11.5960179, 0.00134713154, 0.671253596,\n        5.95725746, 0.954494127, 11.7194078, 0.0011811059, -2.08523238, 104.516327, 35.5388887, 11.7665374, 0.000455291218, 0.430401017, 87.0522146, 18.7440493, 11.984161, 0.00493823416, -1.4483144,\n        121.904718, 1.16436916, 12.070221, 0.0111921808, -0.540774273, 20.40989, 0.41872406, 12.084489, 0.00568695972, 0.0190224637, 149.093437, 1.6588204, 12.1375079, 0.0327846479, -0.648897078,\n        52.2916983, 7.70876197, 12.2970692, 0.00144512203, -1.72460173, 139.359544, 1.88735107, 12.4004407, 0.0301628248, -1.49536502, 74.0632287, 3.81262873, 12.5751719, 0.00142458883, 0.795142585,\n        21.5261655, 0.282040203, 12.6687756, 0.0034493611, 2.10299566, 30.2998728, 1.42046662, 12.8811389, 0.00279454798, -1.00319694, 95.752442, 12.2031287, 12.9381362, 0.00304421252, -0.316524245,\n        46.2623297, 0.214285714, 12.9509969, 0.126701854, -2.79505141, 130.590455, 5.99459586, 13.0462039, 0.00986975399, -1.66798373, 69.6861514, 17.9206569, 13.2617979, 0.00108556197, -1.35932381,\n        87.0704252, 8.6679267, 13.491998, 0.000421231694, -2.22636625, 8.33228704, 5.02462852, 13.5981619, 0.00188715109, -0.980417573, 134.957237, 7.702622, 13.9156083, 0.00296827241, 0.702759529,\n        78.4265181, 21.9213184, 14.1862238, 0.00104554953, -1.98328136, 89.3239899, 0.221178126, 14.2285358, 0.0529282613, -3.02129353, 39.4572418, 2.01905493, 14.4953564, 0.00293580372, 1.97043461,\n        121.902048, 18.6509466, 14.5401967, 0.00149506249, -1.45624731, 98.1151924, 0.332906172, 14.6340193, 0.0288169258, -1.99212846, 43.5086739, 4.75540315, 14.6592231, 0.00207324708, 0.0702815725,\n        139.251903, 3.93793718, 14.6602709, 0.00791547266, 1.14970771, 69.6607091, 8.32981326, 14.9293112, 0.00254744217, 0.817005618, 134.980295, 4.09349825, 14.9978995, 0.00812610572, 2.54132978,\n        104.540229, 2.5594838, 15.0264326, 0.00451586104, 2.50393467, 54.8394891, 0.223679106, 15.2109043, 0.104319976, 1.54264342, 104.470642, 24.2856174, 15.3500466, 0.00117174542, -0.421547503,\n        59.2210725, 0.323803278, 15.5387857, 0.00937414959, 2.28883977, 69.6575376, 10.6269606, 15.6359896, 0.000677732638, -0.682910428, 80.7043271, 0.230986599, 15.7593978, 0.067967931, 2.85925683,\n        8.68118912, 0.509379117, 15.8020449, 0.00350264728, -0.722983237, 104.522404, 14.089467, 15.8121362, 0.0037474497, 2.75014309, 104.48544, 28.6031151, 15.8372055, 0.00400258717, -2.31686325,\n        106.697431, 0.607993687, 15.9084661, 0.00965515781, 1.78109556, 110.718504, 0.214285714, 16.1266711, 0.00502521593, 1.4669994, 69.6750074, 19.3553355, 16.1853644, 0.00163744029, -0.944674517,\n        69.6469913, 6.144, 16.3020025, 0.00160444506, 1.91694307, 37.6544323, 0.241743323, 16.3091617, 0.0576839321, -2.45894047, 69.61488, 33.9199275, 16.4606096, 0.000387275298, 2.12074021,\n        3.41840484, 1.13267576, 16.4771466, 0.00245496747, -0.251797085, 104.483157, 44.776753, 16.8165819, 0.000962197349, 2.42784973, 63.4118978, 0.220283445, 16.8243388, 0.089668158, 1.29999552,\n        104.487952, 26.6243296, 16.9949945, 0.0017132799, -0.498905115, 104.481253, 11.2129664, 17.1119902, 0.00147905614, -0.155738189, 126.227571, 8.27210884, 17.2680524, 0.00128721548, -2.54300157,\n        34.8758533, 11.2735151, 17.4360136, 0.000396780771, 0.295054595, 138.215656, 1.01141123, 17.7220891, 0.00385073968, 2.23295257, 115.276936, 4.34116073, 17.984619, 0.000794409212, -0.244819238,\n        69.6596918, 51.7006803, 18.4013642, 0.0001468479, -2.76062351, 74.1005669, 3.72248967, 18.581324, 0.0026263408, -1.25985308, 95.8108743, 51.7006803, 18.6836064, 0.000251070185, 2.81938991,\n        30.4604169, 4.28418083, 18.7923319, 0.000445007673, 2.67715985, 87.0783781, 21.9639484, 18.8633185, 0.001370629, -0.564663088, 104.489257, 48.7767784, 19.0956213, 0.000210202444, 0.776445384,\n        125.641713, 0.789361737, 19.2853563, 0.00234260081, 1.9601178, 52.2475643, 12.0589334, 19.3097134, 0.00025823648, 1.87775672, 72.0248029, 0.215802191, 19.3895649, 0.0676545944, -0.629840497,\n        1.01655813, 1.33783836, 19.6698563, 0.00270720469, 2.82096777, 87.0521971, 4.30709395, 19.888881, 0.00149114178, 3.04644102, 115.404166, 1.03571104, 20.3668976, 0.00105380429, -0.718158193,\n        69.6458852, 15.4685933, 20.4978586, 0.000327656398, 2.1475832, 104.497384, 5.09633171, 20.9398891, 0.00140459542, 2.05245788, 44.7780908, 1.40473553, 21.0371757, 0.000998350759, 0.121975158,\n        106.677954, 1.86709995, 21.2183365, 0.0018895742, -3.00575842, 21.8200278, 3.71507808, 21.4372169, 0.00043534457, 1.25176505, 78.8510215, 0.214285714, 21.4977343, 0.00450434425, -0.956941031,\n        7.0238262, 0.536901958, 21.6877144, 0.00323165123, 0.829846678, 67.5355422, 2.12748363, 21.8180074, 0.00228818454, -1.22515283, 34.8407135, 4.86479859, 21.8925217, 0.000607743862, 0.608188833,\n        84.9380187, 7.53446738, 22.2019413, 0.000599908931, -1.2567689, 76.0941054, 1.47659551, 22.214977, 0.00251201203, -0.405348093, 4.30036125, 2.71976663, 22.331607, 0.000779220136, 0.707570668,\n        93.3855634, 0.883971517, 22.5794346, 0.0011772158, 1.76224354, 87.0443291, 27.6475231, 22.9160588, 0.000389592773, -0.11759714, 0.00647352725, 51.7006803, 23.6899034, 0.000301057106, -2.12511806,\n        113.200367, 16.5442177, 23.7953103, 0.000248230899, -2.4498539, 60.9272553, 6.06267588, 24.076346, 0.00104940912, -1.72517704, 26.1332944, 16.5442177, 24.5671248, 0.000210849669, -1.47393316,\n        55.2661848, 0.282189611, 24.7096942, 0.0228301813, -0.394349126, 67.4264353, 1.52153028, 24.7340726, 0.00251169976, 1.01329135, 10.5485322, 0.473606563, 24.7871527, 0.00295292705, -1.35337476,\n        27.0059473, 0.562332996, 24.8276067, 0.00221986043, 2.50234104, 56.6749625, 6.32642569, 25.1413727, 0.000716303459, -1.07530139, 46.2222002, 0.223158404, 25.399586, 0.0394583921, -2.16703699,\n        82.6510819, 4.92451686, 25.5492125, 0.000604448206, 1.14088383, 98.0592814, 0.477359217, 26.0052299, 0.00254139231, -1.93769828, 60.9072228, 2.65948693, 26.581846, 0.00066612886, 2.34942471,\n        41.288713, 4.13605442, 27.0956941, 0.000329059944, -1.99967363, 76.6347983, 1.16962895, 28.0082593, 0.0016565471, -0.667513777, 8.98215872, 0.513660746, 28.339547, 0.0019988918, 1.35836263,\n        4.37617336, 5.52161051, 29.2172786, 0.000401047899, -1.87714252, 54.3611046, 0.214285714, 29.3269722, 0.0101848498, -2.1994762, 29.4662389, 0.685685554, 29.5028173, 0.00149640174, 2.74882306,\n        71.4231126, 0.214285714, 29.6643773, 0.00513089401, 1.81718331, 80.6338943, 0.369401987, 29.8215937, 0.00713068268, -1.38048182, 37.6161478, 0.214512599, 29.9399523, 0.0128717726, 0.319425497,\n        53.7677076, 0.250779455, 30.6546669, 0.00222237453, -0.281826132, 61.020265, 1.0951536, 30.7343079, 0.000685079052, 1.53251037, 83.2679927, 0.648572811, 31.0095681, 0.000904590847, -1.45357001,\n        35.5854036, 0.537379822, 31.5546416, 0.0009957179, 1.96263923, 69.4723774, 0.214285714, 32.1236983, 0.00180735142, 1.20692757, 89.1887012, 0.214285714, 32.4916921, 0.00231897004, 2.58467699,\n        63.3809329, 0.214285714, 32.7369283, 0.0336787487, 0.638696489, 66.2422793, 2.06802721, 33.0685585, 0.000486446902, 0.532519819, 71.9679644, 0.214285714, 33.2957339, 0.0192038216, -2.46235767,\n        2.88576396, 0.508438723, 33.4425924, 0.00111629916, -1.63402585, 47.0527946, 0.214285714, 33.7750908, 0.00233006139, -1.83175445, 76.1676116, 1.75673172, 34.5605566, 0.000735777757, -2.73081125,\n        0.0120410831, 7.66737873, 35.3995623, 0.0006553447, 1.87650316, 52.2583536, 14.1138604, 35.5114192, 0.000246071655, 3.02012137, 54.8601208, 0.214285714, 35.7471401, 0.0426060401, -2.03754236,\n        84.7695508, 4.13605442, 36.1061988, 0.000318826294, 0.152483843, 56.5238364, 3.64375669, 36.89109, 0.000742167294, 1.58840454, 55.9281996, 0.314623777, 37.8160384, 0.00408802882, -1.2823508,\n        74.035307, 1.53610834, 38.1202737, 0.000473987052, 2.29568095, 45.5461416, 0.214285714, 38.2879194, 0.00173816863, -0.66935004, 64.1931031, 0.753163944, 38.6461738, 0.00267548842, -1.21533731,\n        30.4956457, 5.81712105, 38.7529115, 0.000310672787, -0.0150350832, 20.4274284, 0.260202364, 40.7529597, 0.00163562855, 2.16627243, 4.35601034, 4.3519627, 41.1931886, 0.000263605897, 2.64308577,\n        46.2454556, 0.215998, 41.4694035, 0.0174153327, -2.77764934, 29.7803479, 0.618519649, 41.953863, 0.000704966222, -1.19507349, 80.6076612, 0.214285714, 42.5092282, 0.0025215299, 0.814450254,\n        22.9385262, 1.123381, 45.0509858, 0.000749375127, 1.77369092, 62.9212303, 0.273021467, 47.4846526, 0.00247242253, -0.97117167, 71.9923413, 0.235248239, 48.7009941, 0.00500617406, -0.71144799,\n        63.385133, 0.214285714, 50.6250713, 0.0185439533, -3.07052536, 64.7972222, 0.356932016, 52.5237182, 0.00101575697, -1.04883703, 54.822149, 0.25186894, 52.7073382, 0.0171573115, -0.632424476,\n        46.1668591, 0.309999358, 54.0080556, 0.00432196701, 1.68032635, 55.4656937, 0.277569468, 56.9080314, 0.00150952741, 1.86311973, 0, 0.214285714, 56.9080314, 0.00336555014, 1.34247155\n    ],\n    // Articulation 3\n    #[\n        22.4530505, 2.25523144, 0.21213221, 0.103650789, 0.913862119, 80.5498131, 10.9799094, 0.239770814, 0.0161179051, 2.0164227, 18.0040023, 1.30683401, 0.240633402, 0.151530449, -1.63290135,\n        34.9020072, 0.383624849, 0.250744725, 0.0754723896, 0.82071618, 0.00393806094, 12.4924533, 0.260967112, 0.0444303669, -1.4594257, 134.449385, 0.543453148, 0.307951807, 0.00239612239, -1.2853076,\n        28.8321775, 9.44348127, 0.326527442, 0.0801994993, 2.38517603, 33.0694381, 0.612782852, 0.387592539, 0.54465332, 3.12720836, 51.6600701, 4.54254781, 0.416141324, 0.044599898, -3.06220506,\n        53.6960595, 0.97811829, 0.491786443, 0.121280477, -2.398885, 127.94929, 7.44583891, 0.519179008, 0.00644106038, 0.358164899, 24.3414214, 0.350679548, 0.519750658, 0.232516966, 1.93912149,\n        158.063985, 0.215452392, 0.564323118, 0.0165425307, 1.94750029, 110.100126, 31.808947, 0.675450034, 0.00552535271, 0.551642003, 115.99089, 1.037551, 0.694342182, 0.0172026795, 1.84028355,\n        144.453119, 5.07156881, 0.808909723, 0.00733577661, 2.38297519, 8.21266223, 0.766653363, 0.938153273, 0.114485109, -2.40232354, 69.7751411, 31.5556373, 0.941496176, 0.0202205054, 0.579056766,\n        16.252457, 0.957270539, 0.991274309, 0.26370628, -2.15009021, 69.7432266, 44.9579078, 1.00558995, 0.0453557416, 0.598844061, 58.1652726, 0.577492757, 1.26480405, 0.169011351, -0.182161175,\n        26.1198659, 1.60847138, 1.47764093, 0.192155468, -2.22304847, 83.161817, 1.32717681, 1.59997816, 0.0426254128, 0.603877172, 158.544252, 0.214628852, 1.75632053, 0.0148988386, 0.550796651,\n        154.555868, 3.06735032, 1.83693045, 0.0137744711, 1.34996154, 124.070277, 0.849438796, 1.85517518, 0.0249093741, -1.04810187, 139.113737, 12.0956941, 1.89588544, 0.0174699613, -0.024166241,\n        122.161157, 10.0126819, 1.95838043, 0.0315458933, -1.74758478, 69.6271068, 48.0485142, 1.98112353, 0.0834391177, 2.3348415, 154.429218, 4.38175799, 1.99449336, 0.0141106529, 1.95188314,\n        34.7613939, 23.1946788, 2.04359957, 0.0887423493, -0.865027207, 40.8959139, 0.220472748, 2.04630595, 0.380633336, 1.01680523, 99.2525897, 0.339488742, 2.1313678, 0.0546039641, -0.35543511,\n        69.8775954, 14.9091692, 2.29296504, 0.0136796236, 2.29582855, 161.675319, 0.984480929, 2.3821005, 0.0682864698, -2.88984989, 145.189979, 0.683942059, 2.43254249, 0.0159107698, 3.06763226,\n        45.4181249, 0.314119607, 2.90863429, 0.108436736, -1.35619001, 69.6951195, 34.0772381, 3.00607739, 0.0678319984, 0.633809577, 94.4355032, 0.240696325, 3.07065491, 0.0551858884, 0.149592125,\n        69.5920045, 31.5720721, 3.08367624, 0.0319570235, -1.47809265, 139.380252, 6.83416188, 3.09044422, 0.0091396765, -3.00459251, 150.181415, 2.52972225, 3.28050484, 0.0201608045, -0.498969677,\n        104.038897, 8.49538765, 3.4465932, 0.00165403031, 1.84091417, 40.9915213, 0.458876108, 3.46677798, 0.161205055, -2.84790237, 25.694909, 9.55099545, 3.56941413, 0.00480767205, 1.68722927,\n        73.9972037, 7.23699779, 3.64533929, 0.00772672716, -1.02375672, 143.634385, 7.37532049, 3.88869371, 0.0196720365, 2.97831146, 130.687667, 8.76651397, 3.93694609, 0.0197605856, 2.6525164,\n        43.2477873, 0.429392787, 3.94680066, 0.0924793974, -1.80364863, 69.7124616, 27.6957657, 4.01271864, 0.0699205411, 0.51577394, 68.7794548, 2.68012313, 4.0722212, 0.0183627519, -1.63955319,\n        52.2781271, 16.5680341, 4.14906541, 0.0443249357, 2.32843889, 105.322904, 27.7813694, 4.26608155, 0.00368160232, -3.11727721, 0.0398195626, 0.632862765, 4.51269702, 0.0140331293, 2.29896313,\n        0.0723374722, 50.9313463, 4.63550511, 0.00282776633, 2.08850558, 60.4125664, 0.711237467, 4.74620116, 0.0330855051, 1.99633808, 62.5288393, 0.766742622, 4.75405717, 0.036748217, -1.80344721,\n        159.435341, 0.214285714, 4.76174968, 0.0285060149, -2.47923362, 158.360871, 0.359108943, 4.79648885, 0.0141401828, 0.442683587, 82.8523406, 1.91127638, 4.81639964, 0.0292413619, 2.12326293,\n        113.154374, 8.14577641, 4.87100187, 0.0059692094, -0.86779438, 12.8246093, 1.90913055, 4.91018334, 0.0034107724, 2.69501237, 113.225313, 17.9392083, 4.99651388, 0.0316221186, -0.768048879,\n        69.593258, 20.3129417, 5.01571113, 0.0445042702, 0.400706964, 52.8681899, 0.882204648, 5.04065951, 0.0300541848, 0.307629067, 37.0447192, 3.31569191, 5.05415385, 0.0271630984, -0.996650726,\n        104.406677, 12.6527089, 5.46433584, 0.003628546, -0.0307954379, 119.587491, 0.966209968, 5.67787373, 0.0106550747, 2.20247431, 139.283527, 13.0025975, 5.87426058, 0.00392782303, -1.54076869,\n        104.520165, 19.5271398, 5.99470098, 0.0162371402, 0.912027123, 17.2094471, 12.6892825, 6.00968455, 0.00503165612, -2.88805555, 87.1096682, 37.4667506, 6.01112544, 0.0266304734, 0.19793122,\n        32.5572953, 0.215267551, 6.10314529, 0.208657723, -2.38936495, 42.2247699, 0.401053838, 6.27954077, 0.0652256744, -1.39063988, 97.5062654, 0.221675684, 6.72760778, 0.0842252186, -2.97593469,\n        152.388936, 8.01150629, 6.85024003, 0.0024667356, 2.09964586, 139.328648, 5.30367802, 7.00420292, 0.00568840032, 2.90469137, 8.7709061, 51.7006803, 7.02003595, 0.000735585407, -2.08512067,\n        87.0656271, 23.8660385, 7.02583849, 0.0307431908, 0.0207496914, 113.543527, 2.01150641, 7.0615385, 0.00807612883, 0.18683948, 152.520553, 7.44774846, 7.12432102, 0.00248422587, 0.574437917,\n        152.230156, 8.27210884, 7.14645384, 0.00237046678, -0.376025096, 69.657209, 18.865249, 7.14786638, 0.0221166637, 0.0133731821, 71.7362132, 3.42977191, 7.24240473, 0.0206437438, -2.11837736,\n        0.0404431932, 29.4684138, 7.71874554, 0.00116965985, 2.1620328, 159.898217, 0.292643921, 7.73632693, 0.0191910915, 0.0624333146, 156.760111, 7.26665521, 7.90038095, 0.00430900603, -2.24826361,\n        139.285104, 32.9745591, 7.90199729, 0.00188529933, -1.84152423, 159.71716, 0.735642095, 7.91702424, 0.0187670988, -2.04224904, 104.465076, 11.8157472, 8.02635863, 0.0149778079, -0.297387404,\n        69.6269299, 23.5984237, 8.06918206, 0.0168655821, -0.830240116, 43.5527675, 13.1569328, 8.20176165, 0.00801248468, -1.17420877, 141.547265, 2.4401311, 8.44330328, 0.00860649645, -0.41196299,\n        19.8834618, 3.59385513, 8.56113005, 0.00533404385, 0.140460024, 89.4259402, 0.240769105, 8.56717327, 0.130727357, 0.491536958, 76.1536978, 5.72510586, 8.62136448, 0.00282997893, -2.80965738,\n        104.472424, 13.2537924, 8.91097115, 0.00785203498, -2.14190631, 8.745113, 30.6137227, 8.99072546, 0.000785083424, 0.712239333, 48.0129133, 0.215809928, 9.13896291, 0.0463518088, 1.30018505,\n        52.2624847, 11.0337522, 9.14137868, 0.019013326, -2.95761077, 65.6986357, 0.578774681, 9.35721969, 0.0639496369, -1.754219, 126.156571, 2.98956887, 9.36229036, 0.0055476501, 2.24694441,\n        87.0751575, 32.6274495, 9.4030041, 0.00177231899, 1.37034893, 64.3377219, 0.698657989, 9.53056162, 0.0552636365, -0.0106153816, 131.59849, 0.214325164, 9.60101263, 0.0167560274, 2.91744394,\n        34.9651802, 13.1523289, 9.6801319, 0.00448366596, -2.62040142, 113.185335, 4.91939297, 10.0159576, 0.00811951376, 1.53287406, 130.604889, 16.9621851, 10.0608595, 0.00258676685, 2.72349219,\n        78.4229862, 8.19667267, 10.0883957, 0.0114217847, 1.16288506, 17.9215494, 0.417484446, 10.1300782, 0.00658436981, 0.316523513, 24.7142106, 0.454713941, 10.1403403, 0.0244106228, -2.53625962,\n        73.4303136, 0.567198982, 10.145897, 0.0836375421, 0.734049818, 69.6833563, 17.8400219, 10.2707874, 0.00770342889, -1.08568848, 8.73990773, 4.86627113, 10.4656532, 0.00161304281, 1.1064855,\n        26.1634018, 17.6875572, 10.6866479, 0.00239597171, 2.95542001, 27.9368816, 0.836634026, 10.7165468, 0.0041657515, -2.8741755, 95.7892043, 6.16496161, 10.8003794, 0.00225781528, 1.1023291,\n        104.512209, 17.5793156, 10.9905533, 0.00375827578, -0.22236287, 69.6995583, 35.3041755, 11.0751381, 0.003622198, -3.14787509, 113.187198, 12.8016822, 11.2444203, 0.00118140044, 1.90025256,\n        8.99306794, 1.96367995, 11.3449115, 0.00183670184, -2.28759244, 56.7628104, 0.817316051, 11.8024775, 0.0435469162, -1.32514155, 49.4705792, 0.551444929, 11.8186228, 0.0442524088, 2.43619922,\n        23.1029277, 1.70736981, 11.93755, 0.00160001827, -1.20850787, 95.7719894, 12.9721551, 12.0069336, 0.00533424083, 0.889221712, 43.6436659, 4.68670351, 12.1699776, 0.00334331965, -0.131758679,\n        130.599172, 19.5666285, 12.1880407, 0.00306343322, -0.499138554, 81.1495171, 0.281127501, 12.2022812, 0.139684832, 2.68410597, 104.391572, 4.26269168, 12.4263689, 0.00161519209, -0.0175892001,\n        69.6623789, 21.7510419, 12.7941722, 0.00196302135, 0.227694191, 87.1061147, 12.9325818, 13.0216798, 0.00279723747, 1.16750098, 138.320992, 2.40656434, 13.1168054, 0.00305767427, -1.78215507,\n        121.993463, 7.44881403, 13.1623457, 0.00295357423, 2.85436066, 0.0633375913, 4.0994809, 13.2834275, 0.000875538185, -1.79697378, 78.3242904, 9.54091477, 13.7229946, 0.00328943016, -1.95447276,\n        48.0335463, 2.68428411, 13.7271001, 0.00084793033, -0.383385115, 141.983015, 0.56359601, 13.9561929, 0.00545679276, -1.28261948, 104.488238, 22.3290598, 13.9746041, 0.00298282587, -0.778991539,\n        142.124402, 0.646079238, 13.9825387, 0.0058919856, 0.481824555, 69.655524, 29.4491304, 14.212397, 0.00179144739, -1.84644305, 113.240687, 5.43039179, 14.4510913, 0.00101057387, 2.86366038,\n        119.23409, 0.309543649, 14.700905, 0.010714562, 3.10486766, 8.82629262, 4.4272722, 14.7439226, 0.000440385845, 2.60832011, 121.888301, 51.7006803, 14.882187, 0.00132962595, 0.957933982,\n        40.6225234, 0.214285714, 14.9527851, 0.133130863, -2.52129787, 133.947615, 0.217237892, 15.0202439, 0.0118344289, -0.34910434, 121.881547, 20.6476604, 15.174299, 0.000403280625, -2.66541477,\n        69.6474142, 6.37864123, 15.2614454, 0.00206408032, 2.57169782, 34.974573, 8.14788032, 15.2919251, 0.00185817667, 1.83311172, 81.4631934, 0.617905076, 15.6286746, 0.0240976995, -0.867981346,\n        69.665195, 27.6111542, 15.6582925, 0.000406607897, 1.5574351, 109.050793, 3.13525925, 15.9226575, 0.00293913925, -2.08083714, 48.6696866, 0.216799469, 16.0113322, 0.152686107, 2.7506615,\n        87.0163744, 3.49744964, 16.1222351, 0.00413651944, -2.22794236, 29.0246535, 0.308636819, 16.3006569, 0.0100418747, 1.26989495, 52.2361267, 14.1706878, 16.3713914, 0.00141388138, 0.145057771,\n        93.4256313, 0.214285714, 16.7317369, 0.00925860951, -2.13004241, 104.463994, 24.9590015, 16.7526258, 0.000619386981, -0.209443692, 123.068426, 0.983855815, 16.7593412, 0.00654157831, 2.59906637,\n        32.4294791, 0.214285714, 16.9971416, 0.0149333761, 0.445741656, 0.0129140249, 48.1574739, 17.0404919, 0.000465894568, 0.223975422, 104.485028, 30.9776758, 17.0593781, 0.0014980334, 0.289741376,\n        130.47429, 0.214285714, 17.206958, 0.0149090933, -1.36468223, 104.495227, 38.6847309, 17.3426802, 0.000471779894, 1.4827271, 34.8881399, 7.50586885, 17.4374698, 0.00082806097, -2.20626955,\n        61.951459, 6.65020173, 17.514618, 0.00149677305, 2.23795435, 134.955686, 3.81611769, 17.5733453, 0.00326511247, 3.12979752, 64.8583589, 0.230956934, 17.8156314, 0.103155732, 1.22741913,\n        104.482314, 19.9302961, 17.9485879, 0.000681278568, -2.40669608, 78.3854736, 7.09168068, 18.2588135, 0.00256581944, 0.823146173, 17.2512706, 3.57393452, 18.286769, 0.000857239477, -0.387623157,\n        0.00400965933, 25.086024, 18.6543153, 0.000321919729, -0.785349059, 34.8475894, 30.7486184, 18.886018, 0.000951779425, 1.12939525, 75.0879439, 0.240099882, 18.9321985, 0.012760934, 1.31322656,\n        52.2389076, 2.54789643, 18.9883709, 0.000893673705, -0.709362483, 127.364576, 0.226717845, 19.1755921, 0.0191377783, -0.452839699, 104.490446, 51.7006803, 19.1985757, 0.000588689682, -2.93631329,\n        115.502064, 1.92649038, 19.2497569, 0.00107735543, -2.44811404, 73.0828312, 0.214285714, 19.2553405, 0.0952257696, 3.03979174, 10.8550472, 0.888449333, 19.4265387, 0.00148820283, -2.43620721,\n        36.9843459, 6.45306949, 19.6698358, 0.00125415402, -0.742077024, 69.6797148, 14.8158052, 19.6987934, 0.000878561226, -2.73075025, 43.1426127, 0.518759522, 19.830534, 0.0081757384, -2.57400268,\n        104.48584, 50.5468921, 20.0565549, 0.000414918868, 0.370400332, 125.387677, 0.41110905, 20.0727409, 0.00419324768, -1.84678749, 56.7948024, 0.218511624, 20.0736936, 0.134080717, 1.49011697,\n        60.9946202, 8.65203365, 20.126492, 0.00218105192, 1.31980045, 104.483541, 18.1284739, 20.4153879, 0.00024673545, -0.646619029, 89.3180957, 0.214285714, 20.7380306, 0.016394439, -1.60965616,\n        69.6782642, 33.7191492, 20.9991479, 0.00055734622, 0.389954418, 69.6823071, 15.9097243, 21.2255109, 0.000783183839, 2.77933639, 104.486755, 51.7006803, 21.2808866, 0.000710359892, 2.2998274,\n        52.2370055, 14.9035998, 21.3868648, 0.000659860779, 2.84030495, 45.7308932, 2.08954198, 21.905718, 0.00222365044, 1.03050685, 121.921917, 16.9003763, 22.2023815, 0.000813762676, -1.42948021,\n        58.7704141, 3.27375774, 22.7621318, 0.00270536912, -0.662331422, 113.212146, 51.7006803, 22.7865887, 0.000245010507, -0.183551525, 135.568935, 0.982312925, 22.8419439, 0.00321013661, -0.0635167291,\n        30.4019382, 0.234526258, 22.8457168, 0.0036951606, -1.92609753, 69.6478992, 6.11469639, 22.8495017, 0.00231430412, -2.5109047, 87.0866277, 11.0344121, 23.1222117, 0.00103165041, 3.01966877,\n        49.4774835, 0.437506725, 23.2586028, 0.00487027385, 2.84515886, 122.172856, 0.834773952, 23.6115607, 0.00300165864, -1.91168258, 65.3546702, 8.19729975, 23.7130074, 0.000883326863, 2.39934557,\n        91.3381988, 4.31673906, 23.844988, 0.000723714682, 2.45183975, 128.94377, 0.285883801, 23.9621984, 0.0131382482, -0.127181765, 120.822216, 0.265641968, 24.1466094, 0.00661484321, 0.725981657,\n        100.12071, 8.27210884, 25.1321067, 0.000293412808, -2.38996482, 41.2787288, 3.33604207, 25.5802392, 0.00170898389, -1.41543198, 60.9616424, 11.7357168, 25.6725594, 0.00113631549, -1.25462255,\n        81.101343, 0.217814883, 25.7715695, 0.0338424543, 1.6152559, 111.139275, 4.07992714, 25.8177535, 0.000542883395, 1.45666034, 38.3512018, 0.6244954, 26.2262944, 0.00327342959, 2.08359558,\n        54.2629981, 0.83329778, 26.8026561, 0.00316873438, 0.212769303, 68.4238882, 0.228468853, 26.9660144, 0.00394689919, 2.63768591, 121.903545, 40.5015947, 27.1037369, 0.000288864298, -2.61278657,\n        87.0487023, 6.11132631, 27.1171594, 0.00064354438, -1.32114089, 51.9352551, 0.414597999, 27.1774944, 0.00171602999, -0.819787121, 80.5673312, 0.382295855, 27.1951932, 0.00618809584, 2.86736683,\n        87.0741855, 17.2611293, 27.5540467, 0.000215611449, 2.02858027, 34.839344, 5.79923762, 28.0594174, 0.0005105114, 2.35822733, 64.8377425, 0.214285714, 28.0919544, 0.046975769, 1.99574964,\n        45.6212287, 0.885358482, 28.1296238, 0.00112161297, 2.11007472, 121.905881, 50.0015593, 28.2234668, 0.000227728493, -2.87839662, 58.7658233, 2.62709024, 28.4445152, 0.000638020906, 2.35154167,\n        69.6516952, 3.55276073, 28.7035827, 0.000961962377, 1.1665817, 104.49005, 8.06492899, 28.9952655, 0.000244095009, -1.73436928, 30.4652844, 3.0245251, 29.6192573, 0.000549032968, -0.876195382,\n        63.7843121, 0.2206351, 29.8525836, 0.00261653108, 0.176732993, 108.844465, 4.26442743, 30.0075278, 0.000314632941, -2.86008499, 92.3414236, 1.15240626, 30.8278931, 0.000604107665, -1.61492974,\n        40.5096603, 0.214285714, 30.8422515, 0.0253661278, 3.09484377, 48.5881074, 0.214285714, 30.8962534, 0.0430090748, -2.53678417, 78.4015326, 3.83211598, 30.9182803, 0.000907466531, 2.66110387,\n        113.23433, 5.31050233, 31.451845, 0.000359962402, -1.154131, 52.2494855, 4.38309946, 31.7392279, 0.000643080961, -0.00138667348, 47.8898916, 3.8978472, 32.5129764, 0.000483930037, -2.7676845,\n        87.0600383, 9.24863762, 33.0362213, 0.000358717371, 1.37905812, 72.9640961, 0.246413813, 33.2874657, 0.0221616479, -1.60444555, 129.491758, 0.977017914, 33.4384823, 0.00278727603, 2.57580898,\n        69.6325773, 6.35930099, 33.73793, 0.000631629858, 1.45504225, 104.489558, 41.0399858, 34.2531638, 0.000119962442, -2.3368233, 39.4679282, 0.721283613, 34.4802298, 0.00158269058, 0.345594527,\n        69.6594814, 26.39645, 35.8047958, 0.000151075922, 0.42258726, 56.7486016, 0.218521413, 36.6908536, 0.0365394569, -2.50976487, 52.2537262, 14.7939072, 38.780063, 0.000218458076, -1.72652166,\n        73.6988573, 0.282650255, 38.9759174, 0.0032844846, -0.821674746, 42.855601, 0.329546758, 39.1998182, 0.00199798135, -1.67909291, 121.91254, 2.55575775, 39.2902637, 0.00100064753, 1.43807201,\n        52.2466066, 17.9411566, 41.6107278, 0.000281776075, -2.71781451, 60.9487398, 12.3806559, 42.6513185, 0.000295761046, 1.84793755, 64.8584816, 0.214285714, 43.6185312, 0.0279689649, -1.0473091,\n        129.51694, 0.214285714, 44.2774869, 0.00506517226, -0.0555317798, 40.5289535, 0.214285714, 45.1843698, 0.00502591128, 1.42853913, 29.6657521, 0.632802355, 45.7896689, 0.000813726072, -0.90110215,\n        39.1998438, 3.3794268, 46.0398164, 0.000432333096, 2.60290279, 48.6447476, 0.214285714, 46.3542579, 0.0251692466, 2.39596063, 72.994893, 0.265896997, 47.0218298, 0.00821870879, -1.90087562,\n        49.1745907, 0.305775928, 48.4930721, 0.00184391688, 1.33029707, 56.7433162, 0.216511839, 49.3885483, 0.0222180892, 1.3830901, 121.56312, 0.269183096, 51.3002243, 0.00241806345, 1.70100587,\n        56.2613094, 0.214285714, 52.27246, 0.00251327951, -1.24816726, 64.6450459, 0.214285714, 53.4459998, 0.00766087053, -3.03991078, 0, 0.214285714, 53.7936768, 0.00421349887, 1.10858462\n    ],\n    // Articulation 4\n    #[\n        2.01105977, 0.28042433, 0.62646164, 0.154079394, 0.434200811, 131.637467, 5.77885502, 0.627481777, 0.0748679337, 0.412800819, 79.7861829, 1.83354772, 0.642207331, 0.0694519764, -1.32999097,\n        123.889598, 3.377075, 0.703267945, 0.0837702603, 2.78838901, 149.042955, 2.81659671, 0.736021655, 0.0486558101, -2.72198919, 39.2449586, 11.1369046, 0.768013643, 0.0380567386, 2.86118578,\n        106.301871, 47.9513836, 0.787610134, 0.0293609914, -0.90581147, 19.4025765, 7.98704879, 0.984480425, 0.0475763448, -2.97229808, 69.4551071, 35.2067452, 1.05211197, 0.0901578596, -0.406675071,\n        156.36956, 5.99140172, 1.12348379, 0.0144429716, 2.14934581, 156.313714, 5.93147548, 1.13442247, 0.0142157775, 1.75787321, 156.265568, 5.91360028, 1.14679251, 0.0140455973, 1.30707461,\n        156.228227, 5.95064906, 1.15937196, 0.0139260521, 0.840882297, 156.206617, 6.06229636, 1.17081273, 0.0138514973, 0.407090803, 156.295313, 6.62520611, 1.17745474, 0.0138501967, 0.0918723459,\n        156.48382, 7.84941282, 1.17936565, 0.0138906356, -0.118381655, 156.449802, 7.59874559, 1.18201331, 0.0139316939, -0.188662041, 156.311551, 6.89778106, 1.18300676, 0.0138452247, -0.141980632,\n        69.0802511, 45.037196, 1.24297898, 0.018151707, -0.940046733, 92.1180431, 0.337510585, 1.55627562, 0.0992002787, -0.930655065, 22.9842063, 2.61986239, 1.55911483, 0.0863435803, 2.51177011,\n        93.5214096, 0.253935665, 1.5709295, 0.0855522575, 1.5592371, 104.508926, 31.4004945, 1.99176899, 0.0282978676, 0.648594723, 69.6776785, 34.1807223, 2.0557423, 0.0483845869, 0.246831658,\n        148.340295, 3.07759459, 2.75691425, 0.0386907778, 0.494590845, 51.6194055, 36.5835136, 2.99689282, 0.00911039989, -2.62291231, 105.057585, 51.0291949, 3.62057376, 0.00579995217, 0.90527066,\n        145.066625, 6.89595057, 3.68624429, 0.0358514211, 1.53801124, 70.8517001, 0.911698699, 4.1716755, 0.0125188647, -2.68809024, 114.409011, 0.694165468, 4.22658974, 0.157740434, -2.94616745,\n        11.2928788, 0.301409718, 4.29995029, 0.208367682, -1.94417896, 67.0375276, 0.912792357, 4.47597592, 0.0282841187, 2.07519353, 43.0062982, 4.05045907, 4.83367298, 0.0244578319, 2.33364424,\n        63.5472095, 0.61646045, 5.01156675, 0.170455514, 1.07252091, 5.10810432, 0.947025847, 5.8009225, 0.065564643, -2.02174686, 70.0003255, 51.7006803, 5.95563906, 0.0221224361, 0.341695879,\n        34.941259, 39.394047, 5.96190298, 0.0435609025, -1.64925825, 37.7387591, 0.99650025, 6.01936216, 0.174629691, 2.92646515, 154.950568, 0.64467123, 6.06110854, 0.0268116644, 1.64635873,\n        154.923098, 0.658626281, 6.09497565, 0.0269512152, 0.436522366, 95.0142423, 0.280384887, 6.33769192, 0.0597855321, -0.834215127, 89.0209699, 0.588171289, 6.43526954, 0.170512157, 1.88404617,\n        69.5514824, 51.7006803, 7.014273, 0.00420888218, 1.77483286, 19.8206068, 0.623342195, 7.18053061, 0.0707153196, -2.98719533, 146.673304, 0.577640209, 7.28396226, 0.01343929, 1.6709966,\n        146.69991, 0.567725673, 7.30996214, 0.0135257285, 0.690736504, 66.6166351, 0.255638268, 7.57156872, 0.0789873657, -1.13687584, 69.9476469, 15.4520617, 8.00658699, 0.017889978, -1.41271816,\n        141.325613, 3.25105896, 8.16957136, 0.0154063728, 1.92550114, 126.331333, 4.80609955, 8.28297945, 0.0122287994, 2.48097688, 19.3125515, 0.350758148, 9.03190903, 0.0729055684, -2.89788696,\n        0.0333904953, 26.3125819, 9.06199002, 0.0350142121, -2.27978511, 141.789259, 1.84695516, 9.44614913, 0.0227150351, 1.38106712, 6.23539376, 0.221045463, 9.45887162, 0.0571886795, -1.67337056,\n        52.4099892, 27.3066735, 9.83865959, 0.0068005148, 1.44316108, 129.121023, 0.2784308, 9.88069889, 0.0849763795, -2.9518811, 118.044604, 0.958241395, 10.0280184, 0.0864747496, -0.360112374,\n        109.964439, 1.11199201, 10.2174054, 0.0199774511, 2.14684706, 102.366334, 0.653914266, 10.6347586, 0.066985991, -3.11216958, 120.831556, 1.10699876, 10.8304661, 0.0375791993, -0.240963901,\n        78.9502446, 3.17124018, 11.2878884, 0.00828163442, -0.375825959, 132.862983, 1.3548117, 11.7390329, 0.0220472249, 1.84666704, 26.0840406, 13.377253, 12.0592209, 0.0133010064, 1.84089283,\n        46.2028797, 2.71851279, 12.5154731, 0.014283826, -0.502561246, 99.6445137, 3.42805138, 13.0776471, 0.00177293458, 2.93767995, 156.661905, 7.5999196, 13.3077431, 0.00298390107, 1.34905024,\n        156.676041, 7.75370797, 13.3979238, 0.0029841015, -2.10724325, 124.880703, 0.214285714, 13.603325, 0.0334342478, 3.10770334, 58.9671026, 14.3172843, 14.3303749, 0.0030745434, 1.30971762,\n        30.0466783, 0.419086731, 14.3972879, 0.0158452011, -1.22967851, 0.0203791284, 23.3033865, 15.0485045, 0.00986198936, 1.46345047, 139.325699, 11.9229918, 15.3094974, 0.00577266547, -0.261928226,\n        161.18128, 2.01908982, 15.3628117, 0.0061751345, 2.45352087, 156.881425, 11.592738, 15.8019974, 0.00265536686, -2.23203328, 16.5020209, 0.318416161, 15.8709326, 0.00619645848, -1.6239425,\n        26.0664365, 18.8269595, 16.7526438, 0.00105348711, -0.0956540951, 156.493592, 23.2175115, 16.7872129, 0.00201606339, -0.230454597, 34.8412768, 26.6249453, 18.2569168, 0.00891565806, -2.22859107,\n        123.945221, 4.38244481, 18.4076886, 0.00375366681, -1.63313368, 87.0752144, 26.7738965, 18.4090115, 0.00556969502, -0.656785658, 50.8392509, 0.859472165, 18.737474, 0.0383335659, 0.537463103,\n        22.8367707, 0.326273718, 19.0038028, 0.0174899353, -2.70758305, 104.957082, 0.682620036, 19.0864594, 0.00987631564, 0.954295759, 34.8112195, 41.8174276, 19.1277041, 0.00138531214, -0.920040762,\n        79.0430889, 1.96248707, 20.037304, 0.00679754003, 2.79314857, 56.1609519, 0.695305499, 20.6204424, 0.00836484935, 1.77800338, 139.350599, 2.35426656, 20.8735031, 0.00191417009, 1.89523796,\n        69.6651917, 46.0058929, 21.1009776, 0.00329272772, -0.742987615, 42.1138887, 1.17735491, 22.570456, 0.00533711306, 0.354953966, 0.0263783275, 16.3920068, 22.9110675, 0.00698357683, -3.07092449,\n        12.5582572, 3.02198581, 23.0542606, 0.0186857079, -0.567726963, 104.38109, 3.94822107, 23.5491262, 0.00802553103, -2.30069648, 76.1726114, 0.464342206, 23.6223482, 0.0463857477, 2.43027819,\n        130.657305, 6.75880603, 24.1892304, 0.0122578971, 1.15834961, 156.736135, 8.93075665, 24.2897453, 0.00215216352, -2.27242085, 156.734869, 8.93738675, 24.294605, 0.00213222392, -2.44196886,\n        156.729746, 8.93078512, 24.311892, 0.00216407345, -3.04304129, 156.725, 8.92068813, 24.328516, 0.00217747074, 2.66342346, 34.8056285, 10.1344256, 24.5447284, 0.00440664538, 0.0205308259,\n        141.506992, 2.32100336, 26.0373353, 0.00709494643, 0.872835992, 69.5259559, 3.91574048, 26.9343225, 0.0094004892, 0.859072467, 34.859093, 21.6202699, 27.0853385, 0.00332816379, -0.56622779,\n        110.277786, 1.39775389, 27.3486783, 0.00749073848, 0.56338679, 86.2594784, 0.868111689, 27.408765, 0.0132597654, -0.200785781, 117.786757, 0.214285714, 27.4499298, 0.0353166015, 0.18187681,\n        61.3391136, 0.6822116, 27.7079014, 0.0111798316, -0.0497955457, 34.7895676, 25.9870896, 27.7738035, 0.000979517937, 2.41214434, 11.2005351, 0.697015887, 28.1560054, 0.0276995898, -0.934214583,\n        114.183547, 0.400138822, 28.6905858, 0.019837477, 1.363764, 99.8448047, 4.11371806, 28.9794724, 0.00470669875, 0.446201332, 88.6435337, 0.214285714, 29.0344433, 0.05981116, 2.71868747,\n        34.8327951, 51.7006803, 29.6208934, 0.00138699083, 0.776949992, 0.029623337, 18.182902, 30.3378552, 0.00535687172, -2.29927016, 118.562781, 1.1551435, 30.4674832, 0.0150250825, -0.7415719,\n        52.2465837, 16.5442177, 31.1164006, 0.000402311031, 0.30964585, 69.8269005, 2.24883629, 31.5865981, 0.00513550245, 0.606355449, 120.928568, 2.34486868, 31.8742178, 0.00311870927, -0.168845968,\n        134.8582, 0.951235559, 32.53072, 0.00788355174, 1.32667375, 52.2130741, 21.5592087, 33.690731, 0.00126107619, 2.5614169, 104.502936, 1.97976025, 34.8497186, 0.00442020512, 1.54260494,\n        37.277043, 0.223950205, 34.883474, 0.075668698, 0.538562599, 21.7795357, 0.401325515, 34.9338201, 0.0025423057, 1.58937511, 34.8432918, 3.96724577, 35.1744756, 0.00287383242, 0.893033271,\n        87.0074528, 8.34378186, 35.1990961, 0.00242506928, 1.54822536, 111.352102, 0.346991323, 35.6048427, 0.0108096552, 0.961874343, 131.693749, 6.13541101, 35.8015138, 0.00222997902, -1.43087873,\n        17.4401867, 1.03798963, 35.9056078, 0.00374384251, -2.75132067, 8.75374674, 0.910165691, 36.1318606, 0.00188262623, -3.08377488, 90.8883334, 0.546069362, 36.4399991, 0.00499901862, -1.44106761,\n        44.0259809, 0.214285714, 37.5444885, 0.0149905784, -3.13869081, 87.0512698, 35.4355502, 38.4470882, 0.000443358821, 2.14796739, 69.6455974, 14.3122468, 39.0606831, 0.00215684346, -0.891382162,\n        130.644948, 0.526047798, 39.111905, 0.00841857881, 0.370008771, 26.1215334, 6.3682274, 39.1969644, 0.000577528579, -2.70811449, 69.6741958, 10.0409841, 40.2729483, 0.0013369192, -1.51272083,\n        52.077847, 0.935273828, 40.3812959, 0.00522444989, 0.0940492191, 113.225318, 9.21664556, 41.3105106, 0.000842044195, 2.01759435, 62.922427, 0.215150518, 41.6190396, 0.0623838132, -2.0841951,\n        52.202629, 16.7082028, 41.8065464, 0.00156983932, -2.11053472, 128.424085, 3.09485019, 42.2198313, 0.00281960702, 0.380120197, 69.6801288, 11.2732067, 42.5479413, 0.00209084999, 1.10100888,\n        1.5670404, 0.214285714, 42.8417249, 0.0120557976, -0.775157074, 69.6502184, 31.1527865, 43.3389606, 0.00059914432, 2.91152536, 139.3276, 8.27210884, 44.3499455, 0.00104338464, 1.72018871,\n        2.03975571, 1.33671949, 44.7565099, 0.00617654997, 0.907910758, 26.0101915, 2.96085303, 45.0162323, 0.00158822055, -2.36272156, 142.62959, 0.525829835, 45.0592804, 0.00456407511, -2.49198472,\n        108.826869, 0.455478422, 45.1183442, 0.0104559757, -1.44167064, 52.3062901, 5.8821135, 45.2134349, 0.00132257038, -0.538357021, 100.190227, 4.93329718, 45.5715273, 0.00154287045, 0.75168937,\n        78.2020185, 2.81417749, 46.0086588, 0.00127324767, -0.748713199, 71.5219361, 0.2975282, 47.8680105, 0.007351722, 1.42186724, 52.1986332, 8.53656205, 48.1309498, 0.00179861661, 0.0471559916,\n        108.979161, 0.214285714, 48.2665249, 0.0124086676, 0.00921229135, 93.7156813, 2.54099018, 48.6421649, 0.00331373137, -1.56937018, 121.900407, 6.43958728, 48.9497759, 0.00101653038, -2.72260007,\n        138.201206, 1.82741675, 49.0539383, 0.0014149754, 1.33502574, 15.9029924, 1.21139169, 49.2087122, 0.00813352549, 0.229421139, 78.379868, 16.5442177, 49.2286625, 0.000336709016, -1.35665165,\n        30.4433479, 1.60440303, 49.3391654, 0.0036562469, 0.863930116, 8.84221427, 9.52786721, 50.061481, 0.00146516657, 0.485258317, 19.654541, 0.446667304, 51.891923, 0.0483842086, 1.84856971,\n        69.6578181, 51.7006803, 52.9266588, 0.000195507765, 1.0350475, 134.974723, 2.44041674, 53.4277575, 0.00115670196, 1.3205781, 33.5683653, 0.341276161, 53.6240453, 0.0111108165, -0.822132656,\n        24.0160795, 4.57032644, 53.6245896, 0.000973297189, -3.02879139, 50.1774229, 1.63006561, 53.8411759, 0.00136608826, -2.39295861, 121.897193, 14.0963616, 54.1377095, 0.000789492183, -0.890393982,\n        65.2209443, 5.37693207, 54.6810843, 0.00155781742, -2.75768851, 106.052965, 0.362157202, 54.8754661, 0.00292078329, 1.39953237, 34.9032791, 19.4615339, 55.2517092, 0.00101339678, 2.89918713,\n        8.91877855, 3.50363339, 55.7401919, 0.00106552201, -0.722481229, 60.969091, 30.8073337, 55.9224839, 0.00069467982, -2.40510207, 100.392971, 0.850441483, 56.0175759, 0.00268394519, 0.164586926,\n        84.5370804, 0.612305929, 56.4502831, 0.00349741561, -2.17493623, 130.559717, 3.99673621, 57.20921, 0.000960930036, 0.815356812, 87.0210247, 10.0162255, 57.5581546, 0.00199177674, -1.62851848,\n        130.618321, 13.1246432, 58.1238999, 0.000484690896, 2.8042398, 102.750591, 0.637851448, 58.1903321, 0.00328434776, -0.416347541, 46.6653584, 4.66171548, 59.7618564, 0.00226891668, -2.06938461,\n        0.0476020569, 41.0517823, 59.8178439, 0.000497532406, 0.0753449784, 113.213019, 12.5543518, 59.9535139, 0.00100815602, -2.7590179, 28.1313435, 3.80126298, 60.6856996, 0.0038276779, 2.73481392,\n        96.5751977, 0.214285714, 60.838535, 0.00416468101, 0.146485982, 8.75736963, 9.39415207, 61.2626787, 0.00160129169, 2.48629218, 37.278748, 0.293105583, 61.7952817, 0.0358622721, 2.4273411,\n        130.598771, 4.67659375, 62.3850597, 0.00116333757, -1.91469301, 80.6348467, 1.14145459, 62.5565048, 0.00161953916, -0.389461134, 56.638782, 3.47759632, 62.5699985, 0.00114446582, 2.20268403,\n        43.5297114, 14.1195879, 62.8668722, 0.00200644952, 1.39212264, 52.2254304, 12.4281365, 64.9858688, 0.00116507765, 1.37816623, 13.1437113, 2.4867864, 65.7290462, 0.00553223238, -3.08482122,\n        95.7879164, 10.5495981, 66.8866616, 0.000946759812, 0.342427611, 71.9393572, 0.678361086, 67.291105, 0.00637579914, 2.40753949, 43.5306275, 13.8866815, 67.7234548, 0.00118281802, -2.1851275,\n        68.6065528, 0.21578364, 68.511351, 0.00624014835, -0.883971967, 90.1364137, 0.302400516, 69.0571119, 0.0022869749, -2.61876993, 113.171821, 5.84253894, 70.2513262, 0.000402121889, -2.50911564,\n        41.3358725, 4.60876512, 70.5448129, 0.00423581995, 3.04370316, 60.9308167, 14.432171, 70.7123012, 0.000923126573, -2.69245535, 22.8704325, 2.66366404, 71.2477963, 0.00584112362, -1.05358717,\n        84.924321, 3.515231, 71.3724086, 0.000879935372, -0.101510149, 76.2442234, 0.856051198, 71.5488724, 0.0012402365, 2.59960874, 17.3134385, 1.34576128, 72.4075508, 0.0187262016, 2.57811521,\n        10.7883625, 0.926649579, 72.6317085, 0.0111595041, 0.453739777, 28.3569611, 1.82871127, 72.9231834, 0.0170596331, 2.08409746, 78.3547497, 27.0419508, 73.3005895, 0.00067793372, 0.783371425,\n        26.1538269, 1.41142879, 73.4880386, 0.0165870641, 1.07825894, 97.5538434, 0.829505957, 74.3442071, 0.00244170734, -2.29412809, 56.5330477, 2.47073204, 75.0399941, 0.00571803803, -1.32991058,\n        87.0787606, 51.0416472, 75.2221139, 0.000620853063, 0.0193092488, 121.926397, 12.3005123, 75.4930324, 0.000579530885, 0.922026513, 34.8215771, 17.8207759, 76.7629037, 0.000913516902, 2.74841191,\n        3.01491582, 0.597847199, 76.8279041, 0.0011980956, -2.80972756, 95.7911981, 11.0686101, 77.0800452, 0.000572724165, 1.57993345, 92.4906312, 0.848894726, 77.4465142, 0.00156947072, 1.04081118,\n        45.912847, 0.941410204, 77.7864721, 0.00695271536, 0.54150363, 20.45321, 0.410580853, 78.897606, 0.0298768547, -1.40125991, 52.2403475, 12.6208708, 78.973103, 0.00147639587, 2.949925,\n        82.7019602, 10.8747254, 80.2680564, 0.000756385956, -2.47480376, 34.8532951, 41.5459246, 80.4847918, 0.000461442956, 0.448971638, 16.1982283, 1.30980859, 80.571792, 0.0080044178, 2.00447292,\n        69.6472112, 21.1321568, 81.4816711, 0.000807103581, 2.38638138, 30.4251864, 3.19976862, 82.1340032, 0.00263221715, -2.6788321, 69.6632919, 39.8817131, 82.7627176, 0.000228697883, -0.532518801,\n        2.10880751, 1.51347749, 83.2674594, 0.00119432266, 2.14906686, 52.2384767, 26.7812316, 83.8224601, 0.000468915193, -0.0919970992, 113.164014, 1.12312445, 84.5415201, 0.000969639273, -1.96471399,\n        34.8259856, 6.2128158, 85.493663, 0.000310931117, -1.10289108, 60.9517627, 13.3318415, 85.8328659, 0.000192216145, -0.88139666, 9.76596807, 0.62973758, 87.4633956, 0.0021569833, -1.63980133,\n        102.126989, 1.7524034, 87.6009423, 0.000862113242, -2.06418349, 52.2573069, 9.08449191, 87.779758, 0.000435408425, -2.788154, 43.5345542, 17.7071221, 88.8727186, 0.00036511158, -1.28278948,\n        23.9230895, 0.971621849, 89.3511041, 0.00278149613, -2.87556796, 19.5022581, 3.64265481, 89.6126894, 0.00307358122, -1.21848622, 69.6610125, 18.9986581, 89.8412191, 0.000253140099, 3.03343028,\n        56.6474838, 3.88933733, 90.8487537, 0.000636843831, -0.0736067893, 15.5649788, 0.229885725, 91.6927867, 0.0038949516, 2.20409802, 69.6613104, 46.3983217, 92.0961096, 0.000236231838, 3.01586412,\n        88.4335859, 0.737925567, 93.3191392, 0.00189619497, 1.18333117, 69.6593275, 45.7019435, 94.2189128, 0.000133153084, 3.0422515, 18.757153, 0.284682357, 94.4779063, 0.00305620069, 0.604372993,\n        6.25480945, 0.250811247, 95.145241, 0.00138280756, 0.218748923, 19.5713493, 0.386306699, 95.1838691, 0.00454595961, 0.932284393, 111.11642, 0.95678437, 96.9842235, 0.000843282587, 0.43262951,\n        69.6595466, 41.040068, 97.2321955, 0.000146261057, 2.41980374, 50.1317384, 3.33067229, 97.4390829, 0.000674402808, -3.11112178, 29.3333605, 1.2965566, 97.6213181, 0.000942853743, 2.91061809,\n        10.9365297, 0.71717088, 97.7612839, 0.00137836243, -3.0786749, 27.0522057, 0.214285714, 97.8166747, 0.00286143007, 1.32409762, 69.6668419, 11.1860265, 100.874132, 0.000160190321, -0.954085123,\n        37.3614821, 0.227201214, 103.396372, 0.0137856231, -0.149415239, 60.957433, 7.26338163, 105.538192, 0.000303236859, -0.504776867, 23.8080439, 1.28452337, 106.507127, 0.000429423073, 2.96464824,\n        51.2618995, 0.532154003, 107.810654, 0.0012579619, -1.07260138, 52.2471587, 14.7288544, 109.969599, 0.000140540983, 1.83730629, 63.5694557, 0.437611632, 111.215583, 0.00201311546, -2.95793475,\n        88.3597372, 0.214285714, 116.545131, 0.00147232485, 3.08543961, 62.8830626, 0.214285714, 119.738674, 0.0226115929, 2.50536333, 37.4439233, 0.214285714, 143.258018, 0.00173576482, 0.349910621,\n        0.00297500844, 0.214285714, 149.2777, 0.0114353538, -0.275694088, 62.8576716, 0.214285714, 167.372524, 0.00668986563, -2.48688645, 0.000310173571, 0.214285714, 172.186426, 0.0189148051, 1.45501837\n    ],\n    // Articulation 5\n    #[\n        103.115562, 0.79180489, 0.260766991, 0.0209089359, -2.34153944, 114.06834, 0.306679682, 0.265230077, 0.0407447912, 0.4130213, 11.1482887, 6.08585708, 0.300000001, 0.12582903, -1.59340258,\n        33.5881671, 44.324178, 0.327500638, 0.0708783816, -0.674186462, 66.9523546, 1.96097582, 0.332676207, 0.118804428, 2.44936354, 42.7855188, 1.96355187, 0.376136916, 0.0603116903, 1.13171457,\n        13.9995625, 1.22016128, 0.39760502, 0.190666965, 0.750315799, 81.9742472, 1.79031217, 0.482107623, 0.0211475706, -0.678834345, 24.7742199, 2.92201521, 0.707667875, 0.0633961922, 2.71554962,\n        21.4499381, 0.368693948, 0.735342512, 0.150745518, -0.359761038, 62.0545698, 2.05768751, 0.746737937, 0.00668807943, -2.76067022, 50.1664394, 1.18368485, 0.793732105, 0.0707646697, -1.12958111,\n        156.649994, 7.16486769, 0.878060089, 0.014736625, -2.04976343, 24.2562092, 0.738236366, 0.96418343, 0.0557118297, -1.24702275, 156.848038, 14.4465709, 0.993238524, 0.0105188272, -3.03299844,\n        156.939354, 15.3719707, 0.993676386, 0.010502911, 3.12413908, 69.6492662, 51.7006803, 1.00263843, 0.0781865623, -3.11062285, 151.330869, 0.226186313, 1.49232841, 0.0300291438, -0.971698154,\n        95.1082895, 0.56521405, 1.58571481, 0.0470094339, 2.08744038, 91.4695432, 0.471342782, 1.67707695, 0.0864712112, -0.393892514, 141.296674, 2.11296507, 1.70977636, 0.0444148244, -0.82318315,\n        117.358841, 0.309757304, 1.91555191, 0.030417974, -1.22699859, 69.6737526, 46.9739831, 1.96482647, 0.0344892589, -1.33937856, 69.7469645, 50.7259942, 1.99500113, 0.102635291, 1.21190129,\n        109.359959, 0.429100673, 2.08353051, 0.10624612, 2.32826709, 34.8414457, 22.9944894, 2.11144958, 0.0630291254, -2.57363847, 159.267952, 1.41056654, 2.32159256, 0.0323672855, -0.366492223,\n        142.180491, 1.97872023, 2.4794059, 0.0620240029, -1.14001922, 30.1540853, 0.380026944, 2.52772385, 0.274829179, 0.263718972, 129.875831, 0.363131809, 2.58436877, 0.105655964, -2.33762182,\n        61.1847355, 14.540861, 2.63012939, 0.00983522387, -2.73982457, 121.386073, 0.619027401, 2.6886037, 0.0211728723, 0.486802195, 4.65373678, 2.10686332, 2.80601004, 0.0430044384, 1.79758524,\n        140.034556, 1.55032668, 2.84039515, 0.0227555486, 0.835886054, 104.365881, 25.7339127, 2.91165488, 0.00699545796, -1.19865369, 159.440145, 1.41542197, 2.92461353, 0.0346584554, -2.65557763,\n        69.6575019, 33.3369674, 2.99618752, 0.0746768439, -2.12286685, 130.576892, 22.8337668, 3.01053663, 0.0413445045, 1.81546299, 99.482899, 1.01201873, 3.06745289, 0.0591439973, -0.616252779,\n        34.7380039, 13.1814596, 3.09639203, 0.038511482, 0.392279757, 136.991688, 0.421473149, 3.28264477, 0.208952677, -1.14934944, 0.966361425, 1.0368549, 3.43424624, 0.0573395657, -2.44959405,\n        64.7864258, 0.236099689, 3.52152409, 0.10632528, -1.3581505, 152.941534, 0.59922522, 3.54106115, 0.0133308005, 2.6716546, 152.952776, 0.579399438, 3.54807475, 0.0131907655, 1.84708195,\n        152.991173, 0.533086888, 3.55983563, 0.0129626736, 0.381528001, 152.970132, 0.557235132, 3.5972885, 0.0131015466, 2.53080695, 152.937066, 0.606624458, 3.60953749, 0.0134576715, 1.25050052,\n        152.936685, 0.599165342, 3.72365859, 0.013594098, 0.952744392, 152.93918, 0.581802335, 3.87788273, 0.0137521649, 2.4083106, 56.2212252, 0.259321503, 3.98920072, 0.152632344, 1.88820369,\n        152.941094, 0.5694124, 3.99358317, 0.013947122, 1.92812787, 69.6513958, 39.8376493, 3.99694163, 0.030552359, 0.834344319, 145.050504, 0.405174554, 4.06559081, 0.0557321213, 1.64163798,\n        147.577129, 0.86158285, 4.06965658, 0.0224849958, 2.06361427, 16.9039682, 4.44773446, 4.09737395, 0.0124206842, 2.16242193, 69.6647564, 34.4834713, 4.20196989, 0.00572852961, -0.249254119,\n        155.727917, 0.905672788, 4.41018464, 0.022139566, 0.31076405, 69.6820097, 9.8858396, 4.47376501, 0.00912686549, 1.1335176, 149.408237, 0.39560122, 4.4972099, 0.0932141548, 0.296038239,\n        42.0699691, 0.632545641, 4.69096082, 0.00917991838, -2.69046298, 93.4222514, 0.369869773, 4.85677638, 0.0175933572, -2.08680829, 133.962556, 0.407138725, 4.97106671, 0.101814166, 1.51731518,\n        69.5990569, 43.301538, 5.01257173, 0.0113170389, -2.98819208, 130.556718, 5.13788888, 5.06607046, 0.0771183125, 2.28178845, 105.099241, 4.86393858, 5.09252074, 0.0169831726, 2.53486657,\n        124.000873, 0.93721615, 5.17533189, 0.0545884724, 0.201464075, 84.9375655, 4.13605442, 5.22099552, 0.001701447, 0.127821209, 131.18015, 0.309570658, 5.25729459, 0.0812438443, -0.687827368,\n        69.6835381, 33.9716264, 5.36708291, 0.00304257135, 2.52432417, 33.7297726, 3.30833371, 5.37923755, 0.00528774342, -1.17842371, 43.3856052, 0.220580639, 5.39444166, 0.0233160747, -1.82878751,\n        107.42582, 0.566003526, 5.44885575, 0.0969604963, -0.836801713, 127.458404, 0.389206085, 5.57848914, 0.0773466938, 2.35566502, 145.473628, 0.698509707, 5.63971402, 0.0661292687, 1.58696081,\n        142.559604, 0.634920692, 5.69415842, 0.0524493171, -0.699657975, 72.0276051, 0.263610246, 5.7253671, 0.0595267695, -0.150875106, 52.2615152, 8.2237541, 5.83364782, 0.00291254232, -0.201920872,\n        151.330748, 0.453204791, 5.8406611, 0.0344135681, -1.20903216, 116.019553, 0.430938134, 5.85622148, 0.118412218, -0.535455608, 162.433853, 0.221452063, 5.87758456, 0.0144362194, -2.96431113,\n        69.6309899, 34.9006192, 6.02208613, 0.00794988003, -0.1947902, 147.706335, 0.243869114, 6.0605157, 0.0188250409, -0.895690462, 12.5637637, 0.41291615, 6.30828424, 0.0194198797, 1.02309592,\n        117.933794, 0.466297144, 6.48405044, 0.0375365864, -2.63791414, 162.535663, 0.371788357, 6.51363628, 0.0162074991, 2.16870012, 122.729995, 0.214285714, 6.58765267, 0.0547202876, 0.61497089,\n        4.45495853, 3.0467423, 6.88289142, 0.00580532107, -2.79152557, 21.7545046, 3.43082783, 6.93125272, 0.0109365195, -2.94487139, 69.6688641, 39.7932592, 6.96662642, 0.00759500191, -1.69147975,\n        101.553472, 0.214784885, 7.00105571, 0.0242411847, 1.10460495, 126.252882, 1.51017592, 7.12629061, 0.0344763913, 2.59257342, 155.561491, 1.2213379, 7.12827884, 0.0222582009, -2.48472716,\n        34.7819232, 50.3780442, 7.31067091, 0.00196211934, -0.0547592318, 134.392153, 0.272234557, 7.34550894, 0.0778308079, -2.21290244, 61.1484441, 3.32049785, 7.34581553, 0.00488436056, -3.10833518,\n        73.8961626, 0.757776744, 7.61408652, 0.0379475573, 2.6453634, 0.024313793, 5.17870188, 7.67337227, 0.00606553198, -2.41877475, 89.1549702, 1.02109696, 7.70982475, 0.00363894347, -2.70961728,\n        39.3932276, 0.58455379, 7.72147551, 0.0557083355, -0.64672135, 162.555513, 0.493370992, 7.82879062, 0.0164385764, 1.7904939, 66.2223977, 0.214285714, 7.83131283, 0.0117808926, 3.05682065,\n        100.502205, 0.754046549, 7.84712445, 0.0251808529, 2.13332815, 87.1369672, 51.7006803, 8.16042766, 0.00377071748, 1.24350038, 128.557272, 2.05176491, 8.31452247, 0.0387114851, 1.80981398,\n        65.145292, 12.4883448, 8.44215833, 0.00296020368, 3.10430057, 82.0479425, 0.29345967, 8.47510284, 0.0893972257, 2.50575723, 148.291185, 0.368098724, 8.67892695, 0.0301052639, -0.150774395,\n        138.677105, 0.554963595, 8.85135052, 0.0554719187, -2.9954587, 47.7631386, 13.2804814, 8.89145992, 0.00406080918, 0.430008683, 104.54165, 20.1240965, 8.94194876, 0.00508599719, 1.55572026,\n        38.4874571, 0.214285714, 8.95269419, 0.1625101, -1.90015442, 111.630856, 1.3709218, 9.0152348, 0.00708952292, 1.43988764, 30.2255675, 0.23974428, 9.03259052, 0.0469196753, 1.95492249,\n        150.981847, 0.43463578, 9.17947393, 0.0307290838, 0.172107852, 17.705161, 1.62269732, 9.58881711, 0.00269293084, -0.242703668, 4.29285717, 2.68870801, 9.68520751, 0.00277613615, 2.21161806,\n        34.8196469, 0.867554617, 10.0134958, 0.0210865324, 0.774986169, 47.9377122, 3.53902457, 10.0155157, 0.00595094035, 0.183878161, 34.8606539, 47.7400521, 10.0434205, 0.00490837654, -2.91560562,\n        98.6633157, 1.13833069, 10.1065087, 0.0202484534, 1.62935485, 162.204913, 0.21937403, 10.1749507, 0.0177087444, 0.455495962, 21.8230441, 27.8656355, 10.2196411, 0.00191754447, -1.35338755,\n        119.411696, 2.3620758, 10.3547526, 0.0097013093, 2.16336659, 92.4510624, 0.646501898, 10.392357, 0.0159050797, -3.13450726, 60.939556, 8.71099494, 10.4207389, 0.00341716584, 0.81445178,\n        77.8659599, 0.822914407, 10.5385142, 0.00408591792, -2.13308765, 94.68512, 0.214623435, 10.6230265, 0.0123383986, 2.41891564, 125.714419, 0.219748069, 10.6804251, 0.0205635219, -1.04462651,\n        63.8758141, 0.326041918, 10.7687673, 0.101493918, 1.7704057, 156.740686, 21.5112096, 10.9493929, 0.0139417007, 2.66209231, 72.5354719, 0.282625216, 11.0179976, 0.108440938, 2.43482094,\n        104.454104, 9.96764869, 11.0466076, 0.0074507229, -1.93464904, 55.3928425, 0.217155094, 11.0631481, 0.169623723, 0.974823371, 142.54579, 1.74824265, 11.6258083, 0.00594757076, -2.45370452,\n        17.49012, 15.1395281, 11.649599, 0.00327839531, -1.65003471, 2.12735207, 1.78635929, 11.8923367, 0.00453193944, 1.33834274, 81.1099937, 0.346871606, 11.9277392, 0.102916489, -1.60562849,\n        46.7629366, 0.240333703, 12.0006991, 0.106451143, 0.256327523, 56.4961535, 1.91965716, 12.159994, 0.00888386499, -0.225916357, 142.703773, 1.07963474, 12.3473448, 0.00571968708, 1.95282473,\n        31.7081922, 0.238293634, 12.5019444, 0.0152925699, -0.969088657, 40.0998542, 2.28602569, 12.5646731, 0.00256052001, -1.56802735, 117.676475, 0.322138403, 12.5892491, 0.00955405453, 2.32354747,\n        87.5952079, 3.11551195, 12.781071, 0.00600445193, 1.37874709, 130.638741, 12.4963845, 12.9076096, 0.00687695721, -1.28775738, 69.6863201, 28.3803138, 12.9609696, 0.00287158833, 0.652992588,\n        0.00139010459, 0.273785593, 13.0744756, 0.0326949085, -2.3977391, 96.9858717, 0.956205633, 13.5163639, 0.0127728842, 1.31881398, 136.56886, 0.300779367, 13.5524991, 0.0350604848, -2.24235387,\n        17.4771126, 3.08989622, 13.5751306, 0.00326284431, 1.38440715, 82.5815405, 0.426129952, 13.7212852, 0.0245975458, -2.87222274, 114.32364, 0.493284089, 13.7223342, 0.0201790747, 2.57156563,\n        106.195789, 1.15251834, 13.7470217, 0.0126187617, -0.598730434, 78.5027899, 5.08311541, 13.8285357, 0.00413864844, 2.67929552, 17.3857199, 35.2454959, 14.0781902, 0.00108138347, -2.66636668,\n        98.2868309, 0.23367934, 14.4707898, 0.0363490286, -2.32806813, 142.468391, 0.958679236, 14.6819283, 0.00429394513, -1.80527698, 51.1528126, 0.501684453, 14.7637303, 0.0123234939, -1.29825043,\n        89.6080244, 0.771221507, 14.8096076, 0.0304038012, -2.99879316, 7.47668306, 0.508095432, 14.9423895, 0.00878804998, 2.52797592, 120.920632, 0.460803853, 15.0138933, 0.00799416169, 2.28807528,\n        60.9080951, 15.9110411, 15.4777522, 0.00113146739, -1.17202069, 19.861836, 1.8919333, 15.6179492, 0.00198960491, 1.79916098, 4.12234145, 0.844807113, 15.7166219, 0.00333109896, 1.25005053,\n        34.8259227, 23.9281181, 16.0124643, 0.000620960092, 0.313559747, 143.088674, 0.517006803, 16.083008, 0.00953199627, -0.919688532, 41.2017117, 1.11344417, 16.236536, 0.00747544588, -2.95401798,\n        104.04159, 0.729712487, 16.6281733, 0.00948150508, 1.21320797, 130.613721, 6.9653847, 16.7131754, 0.00583818401, -1.28507712, 69.6683795, 5.94267959, 16.8406141, 0.00198546903, -0.644826712,\n        104.48168, 24.2943688, 16.9804087, 0.00401378846, 1.93219692, 138.519872, 0.43412334, 17.4576483, 0.00835581207, 0.925773845, 140.371105, 0.614601967, 17.5850672, 0.0186658218, -2.20129143,\n        69.6676443, 17.8862105, 17.7996082, 0.00142059094, -2.63431665, 111.160134, 0.712769981, 17.9382656, 0.00347441585, 1.51139151, 128.425458, 3.64246209, 18.1213251, 0.00314006093, -1.61773633,\n        23.8412259, 2.26124819, 18.3371847, 0.00364964404, 2.22781789, 11.9268021, 1.3588538, 18.4235523, 0.0011814494, 2.53257806, 21.7378746, 0.856146836, 18.4526585, 0.00776421492, -3.02656763,\n        32.3822204, 0.871219819, 18.8113078, 0.00182963568, 0.922375219, 90.357576, 0.643568495, 18.8168059, 0.0116838557, 3.06142378, 87.1201785, 14.3846637, 18.9369571, 0.00132355993, -0.314115951,\n        106.965212, 0.405494365, 18.9649706, 0.0121777705, -1.43044783, 121.896372, 8.42345198, 19.0254862, 0.00289478867, 0.178234428, 69.6571404, 51.7006803, 19.3976661, 0.000545165272, -2.22565446,\n        15.7534377, 0.309349899, 19.5457933, 0.00580709709, -2.33987136, 100.188383, 1.06073102, 19.9130269, 0.00276042056, -0.511335866, 34.839072, 51.7006803, 19.9163937, 0.000822350726, 2.80830243,\n        121.911515, 6.60731171, 20.057075, 0.0017839003, 0.470248838, 0.0152966269, 26.4232635, 20.3341788, 0.000691488624, 1.25474521, 103.392889, 1.18807843, 20.7278169, 0.00168816977, -2.37214784,\n        119.706788, 2.75618711, 20.8490011, 0.00191527294, 2.76495581, 52.1966729, 5.23716534, 21.0350867, 0.00185897692, 2.64378368, 104.509945, 51.7006803, 21.1226251, 0.000619767363, 2.11960538,\n        134.976011, 6.67179061, 21.1493897, 0.00165953035, 1.28753228, 46.8749636, 0.27173229, 21.5579352, 0.0609201934, 2.76701517, 17.4692082, 7.44570097, 21.9107232, 0.000754298112, -0.511091497,\n        43.4371161, 5.15264367, 22.2689044, 0.00105827802, -1.17604685, 63.9201244, 0.214285714, 22.3080312, 0.0693108092, -0.914473953, 29.6830545, 0.214285714, 22.5775671, 0.00424942174, -1.49760183,\n        92.4585909, 1.98697613, 22.7659626, 0.00161018853, 2.38097964, 0.00840905002, 10.3548341, 22.8552156, 0.00174877795, -0.445677229, 78.8522518, 0.434165708, 22.9978205, 0.00167254557, 2.77559596,\n        75.0957611, 0.222122083, 23.0163762, 0.00351808593, 2.00719353, 56.5401862, 6.63235106, 23.1535282, 0.000897847358, -1.47661801, 28.3917434, 1.92141406, 23.2466681, 0.00188434677, -1.91368042,\n        34.8233835, 12.0052487, 23.3848961, 0.000822645049, -0.827079266, 83.956795, 0.854585671, 23.9625914, 0.00137937302, 1.49726899, 87.0882286, 30.9114659, 24.1232631, 0.000432794575, 2.3708959,\n        58.215469, 0.214285714, 24.2974567, 0.00402628334, -1.68396841, 87.1336516, 2.62417046, 24.4830266, 0.00147604913, -1.81838041, 8.62952061, 0.214285714, 24.5281263, 0.00533507949, -1.08585871,\n        72.4371377, 0.231517667, 24.6982698, 0.0474308057, 1.54446274, 63.4451693, 2.08704996, 24.8822232, 0.00134625764, -1.02890671, 11.1902744, 0.43181313, 25.0277338, 0.00369465592, 1.88291382,\n        113.200482, 3.76606985, 25.0847937, 0.00220967371, 0.920075959, 26.1570427, 7.06819004, 25.1013682, 0.000558752927, -1.44513725, 113.059619, 1.03401361, 25.202384, 0.00349542522, 0.280104645,\n        80.9554856, 0.251758197, 25.6974023, 0.0204723645, -0.0960141595, 87.066649, 27.1371019, 25.8803085, 0.000738966387, -3.13677211, 87.0761793, 9.57863555, 26.0165984, 0.000801950924, -1.87831312,\n        55.4207093, 0.227364504, 26.2176203, 0.0684646181, -1.23347508, 35.9627471, 0.214285714, 26.586525, 0.00480624123, -0.396088279, 38.3802192, 0.214285714, 26.7280723, 0.0292878798, -2.37672455,\n        109.832627, 1.07728909, 27.0422169, 0.00256278874, 1.9476042, 69.6600999, 17.4352455, 27.528434, 0.000419761323, -0.194277596, 103.415328, 3.01886437, 27.6119593, 0.00139027066, -2.87877354,\n        68.2653204, 0.501267548, 28.1682351, 0.00330291419, 2.75683944, 18.3561092, 1.51110605, 28.6359977, 0.00103806814, 2.4069451, 41.4061876, 1.38406593, 28.6790231, 0.000970337366, 0.123520842,\n        52.2268155, 5.28694469, 29.7758716, 0.000527046694, 2.35716734, 38.0427963, 0.523717977, 29.8310089, 0.00426297172, 1.05620416, 78.3593752, 13.7686541, 30.0217419, 0.000819555117, 0.533633725,\n        8.68947654, 2.33981757, 30.0432426, 0.000971689606, 0.836358971, 87.0915215, 11.4200376, 30.9875195, 0.000705913638, -2.29962172, 97.7380388, 0.877020938, 31.4636229, 0.00140736166, 1.82086872,\n        0.00213340886, 51.7006803, 31.6172662, 0.000319693261, 1.67571835, 69.6779717, 2.96313175, 31.7613734, 0.00113970986, 0.957442371, 89.581151, 0.219911016, 31.872853, 0.00594454763, 2.85275944,\n        60.9546554, 6.11131905, 33.9906219, 0.000405461837, 1.26724717, 0.00458368944, 3.59463261, 34.872022, 0.0016424727, 2.07617732, 85.0784056, 1.30330852, 34.9600118, 0.00124153025, 0.922756892,\n        26.1089183, 2.73726904, 35.3642031, 0.000644047167, 1.6684093, 46.8814518, 0.214285714, 35.6856996, 0.0229457014, -0.558281681, 63.9217906, 0.214285714, 35.98037, 0.0229612618, 2.78015666,\n        72.3930759, 0.220643644, 36.1042929, 0.0209715658, 1.76820454, 69.6802627, 4.83938057, 36.3045251, 0.000539515505, 0.540061811, 87.0746121, 30.7607483, 38.0581518, 0.000250186642, 3.02244679,\n        30.4774355, 5.90693253, 38.3566644, 0.00040208499, 0.769438569, 80.9382781, 0.214285714, 38.4183657, 0.00897566473, 1.14339162, 55.4679047, 0.216553542, 40.0553903, 0.0301011745, -0.362538377,\n        0.00109356015, 0.914285714, 41.2064605, 0.00161833545, 1.94028368, 20.6971563, 0.214285714, 41.6254468, 0.00232433392, 2.37876875, 54.735252, 0.214285714, 42.6950804, 0.00295522407, 3.04493137,\n        26.1226461, 4.73180035, 44.3171953, 0.000490744551, 0.867817843, 56.0035754, 0.274984705, 49.2517493, 0.00311296897, 1.12263638, 63.9049922, 0.214285714, 49.4701151, 0.00903173233, 2.55797964,\n        46.847838, 0.214285714, 49.8382311, 0.012820996, 0.870988943, 72.4838333, 0.233781542, 50.9957241, 0.00705705144, -0.872839279, 61.9186509, 0.214285714, 53.3419089, 0.00235744665, 0.991401011,\n        64.0169895, 0.214285714, 55.2331146, 0.00799102652, 1.6964207, 0, 0.214285714, 56.3654531, 0.0136898026, 1.51332063, 55.2541724, 0.214285714, 56.3654531, 0.00939360461, 0.966625795\n    ],\n    // Articulation 6\n    #[\n        28.2686765, 5.05839035, 0.194459839, 0.0597403441, 2.97316538, 47.8505665, 0.490748853, 0.199423767, 0.0331007507, -2.85986071, 41.759616, 35.5698856, 0.217145982, 0.0198588023, -1.84312285,\n        15.6234194, 0.453698749, 0.233939283, 0.077245784, 1.95365558, 92.0463377, 9.90046644, 0.242183127, 0.0173443722, -0.130414655, 65.7545111, 2.34674089, 0.277396397, 0.0363909316, 1.60468929,\n        151.000823, 0.910316061, 0.293121781, 0.0247337401, 1.80447879, 3.03887043, 2.18135291, 0.297349399, 0.162649702, -0.338360866, 115.697192, 0.342569041, 0.348625325, 0.0367798829, 1.7369044,\n        118.76609, 24.9019806, 0.40127627, 0.0131463451, -2.39277055, 145.049656, 0.645371695, 0.452625519, 0.0120949639, 1.03724127, 1.73271669, 0.283443889, 0.464993197, 0.104590558, 1.76383648,\n        22.6193287, 0.853707454, 0.588635982, 0.149848165, 0.431201544, 21.3166607, 1.48188694, 0.595034876, 0.0754659771, 1.17522303, 145.052552, 0.653313263, 0.636458825, 0.0121991521, -0.741999819,\n        147.761086, 0.22115909, 0.698568618, 0.033761446, 0.0630968832, 111.487336, 0.913381152, 0.835517894, 0.0427296126, 0.30960149, 45.2535864, 0.586886519, 0.864750715, 0.221574506, 0.749130125,\n        31.2783122, 0.564255514, 0.883709529, 0.42906821, -2.49712919, 107.722232, 0.961551407, 0.91240578, 0.0506833498, 1.74042689, 143.518828, 0.359601368, 0.9201331, 0.0144781341, -0.112965056,\n        104.359654, 46.9855721, 0.923584261, 0.0175146253, 2.55283531, 69.5035968, 51.7006803, 0.999485473, 0.0570768703, 1.42181672, 96.9741034, 0.463623327, 1.04799802, 0.187930232, 2.78232178,\n        156.759046, 27.1992585, 1.06555889, 0.0071661866, -0.917175063, 156.621606, 13.4770446, 1.13468358, 0.00646288221, -2.78767507, 156.83734, 12.9389543, 1.19357172, 0.00767867631, 2.2731705,\n        69.5859132, 9.89952382, 1.26361889, 0.00989639436, 1.65797766, 155.877998, 0.462846285, 1.32395229, 0.0154466234, 1.7665554, 24.9816805, 0.585128538, 1.59879713, 0.257668017, -2.77430472,\n        51.8014874, 24.6946832, 1.83420011, 0.0183648963, 0.710333047, 11.0462089, 0.903011697, 1.89275034, 0.0775663554, -2.33609835, 99.2200175, 0.372900737, 1.89361819, 0.0665153052, 2.36125765,\n        130.516986, 14.6369757, 1.93661872, 0.0286472744, 2.22631268, 104.598189, 29.6315158, 1.9984756, 0.0765320968, -2.71585766, 52.1978789, 22.9627615, 2.06199091, 0.127660015, 1.19929779,\n        128.931999, 6.72284408, 2.08631052, 0.00740757507, 0.893180164, 69.6120867, 25.5768681, 2.15023088, 0.041531907, -0.789686948, 18.1292215, 0.345780886, 2.29560183, 0.0659305655, -0.960105299,\n        145.361038, 1.15421633, 2.31020697, 0.0174922414, -1.14439634, 52.3909212, 0.37054248, 2.3282723, 0.108023457, 2.5843929, 95.2426033, 0.398602462, 2.45658823, 0.0451120827, -2.38969483,\n        5.52642013, 4.08659341, 2.46880875, 0.0415364857, 1.96844969, 152.507942, 2.44950588, 2.70758399, 0.0169735028, -1.14812992, 42.147205, 0.652590302, 2.78192033, 0.0707969767, 2.38536658,\n        69.7679189, 1.28110243, 2.90169936, 0.0519181702, -2.82020242, 121.820897, 20.3084057, 2.97861301, 0.00710921776, 0.668597037, 120.177243, 0.366511425, 3.02666996, 0.0284506397, -1.69217059,\n        52.3657182, 20.2160447, 3.0403739, 0.09963302, 2.78768302, 122.782199, 0.392959259, 3.11051621, 0.0731606494, -0.382304812, 130.706007, 2.14086817, 3.40404829, 0.0070732096, 0.908973611,\n        19.5231669, 0.219640509, 3.41371643, 0.0561162442, 3.00502283, 36.8742329, 0.275280497, 3.74660042, 0.103486587, -1.1625989, 34.2213431, 2.57955671, 3.78848873, 0.0598061831, 0.037141018,\n        69.7416501, 48.7873903, 4.02600261, 0.0315021645, -2.42926878, 74.6933474, 1.13639899, 4.02838749, 0.0350245296, -0.928530251, 34.9135936, 37.7455192, 4.17143531, 0.0203397037, 0.513299425,\n        66.6096084, 0.630810416, 4.25112198, 0.0830797293, 0.424310558, 57.3125141, 0.626569629, 4.46407222, 0.0431451846, -1.49742694, 139.237838, 2.10981436, 4.55072121, 0.0198777331, -1.32477261,\n        104.411733, 23.7505791, 4.59882193, 0.00510550664, -0.878778542, 143.435056, 4.04856785, 4.74619318, 0.0216950202, -1.67198655, 130.701623, 11.7778605, 4.7698952, 0.00865004354, -1.6418675,\n        162.020274, 0.214285714, 4.82983221, 0.017894299, -2.28641769, 69.5787879, 20.9392422, 5.06497617, 0.0276177045, -2.15196675, 148.119929, 11.1479008, 5.07616425, 0.0171859643, -2.35368623,\n        93.6033961, 0.306418087, 5.17193379, 0.0790234906, -1.00173979, 69.6871283, 27.7710119, 5.18281561, 0.0169515414, 0.691922338, 156.694126, 1.84855006, 5.2489286, 0.0190885271, 1.61643665,\n        145.050957, 0.272312163, 5.25558541, 0.0270233078, 0.904663576, 84.2570963, 1.67523355, 5.26351437, 0.0268161808, 3.11643793, 82.9685681, 0.297323999, 5.33138321, 0.00931745619, -2.41350331,\n        146.616112, 0.378954626, 5.37810217, 0.0377751664, 2.40302717, 104.508584, 41.3596077, 5.38592304, 0.00597000311, -0.629076538, 4.8687876, 2.01529365, 5.77479139, 0.0182346084, 2.98413665,\n        155.394665, 0.412619875, 5.90125618, 0.0159822189, -2.71205696, 22.4989031, 0.972942675, 5.94865206, 0.0295236542, -1.17384165, 69.6516207, 24.0650898, 6.05617393, 0.0465177322, -1.23400025,\n        113.188557, 22.6380855, 6.0573965, 0.033918012, 3.10193148, 41.3625773, 1.48850099, 6.47082017, 0.0276408765, -1.3126949, 131.152299, 1.19336818, 6.53775083, 0.0166854106, 2.28155334,\n        13.0778862, 23.5739858, 6.59348218, 0.00447564963, 2.04575205, 162.274006, 0.294098023, 6.80770508, 0.0194359942, -0.575618066, 71.698954, 3.07364224, 6.84115114, 0.0159147915, 0.746275976,\n        87.0558872, 26.6289465, 7.01760444, 0.0468759376, 1.08488195, 113.283653, 17.0474148, 7.08513605, 0.0162920087, -1.7568689, 162.385267, 0.358634101, 7.14019819, 0.0179783916, 0.963829419,\n        69.6681551, 44.0831816, 7.1861192, 0.00767525108, 2.8552879, 154.436014, 2.24290736, 7.27887433, 0.0106983602, -0.898895098, 138.237239, 0.872959007, 7.2806353, 0.016473748, 1.46268972,\n        8.94250855, 2.7733286, 7.52684896, 0.00633613705, -2.1049818, 87.0801878, 18.6328976, 7.97240307, 0.0237063239, -0.938718875, 154.661536, 1.4194536, 8.09381161, 0.0106810229, 0.605777078,\n        52.2582256, 10.0890768, 8.12129175, 0.0172661267, -2.22970647, 154.63715, 1.63749586, 8.2383691, 0.0107396224, 2.27265033, 155.278724, 0.468511516, 8.3337601, 0.0161661596, 0.237684281,\n        87.0926408, 6.51638984, 8.34488456, 0.0068916121, 2.57763988, 104.760206, 1.01263167, 8.44324897, 0.0407831188, -1.93715273, 0.000235097662, 48.3580255, 8.55967936, 0.00600338776, 2.66519879,\n        117.128495, 0.659280778, 8.60971664, 0.0453029978, 0.311140711, 34.8283838, 13.2268835, 8.66183957, 0.00547029847, -1.83811982, 27.1153699, 1.41708427, 8.83596816, 0.021337486, 2.70494028,\n        69.6651769, 18.5489985, 8.90892291, 0.00406477806, -1.24313364, 79.4021359, 0.21748446, 8.93344478, 0.12489496, -1.71721918, 69.6763551, 21.8046424, 9.08091879, 0.0120521542, 0.649513406,\n        124.067931, 1.6428779, 9.37532784, 0.0139597322, -1.40082019, 140.439997, 1.66187591, 9.39796411, 0.0168312339, -2.00354961, 110.997286, 4.62425005, 9.55893058, 0.0110664508, -1.35249631,\n        12.9748338, 6.68661697, 9.59045384, 0.0036166092, 0.556522877, 131.806352, 2.15844428, 9.61212099, 0.014605295, -2.34760934, 60.9040903, 3.42249122, 9.61283905, 0.00514749877, 0.349516006,\n        69.6821059, 26.2222225, 9.63658892, 0.00333208593, 2.94150917, 110.491006, 0.653357521, 9.85584766, 0.0352824174, 0.747122762, 85.2653926, 0.676790907, 9.90614016, 0.0287628072, -0.0394419685,\n        31.0303232, 0.325331949, 9.91814235, 0.0686711724, -0.1707995, 78.3449701, 14.927358, 10.1343639, 0.0119314015, -1.28392294, 0.0749087981, 13.3844296, 10.1718984, 0.00123384381, 1.22067616,\n        39.0865038, 4.55890739, 10.6625784, 0.00717294261, 0.944730925, 69.7103338, 40.8709997, 10.6743325, 0.00180949652, -2.7465894, 50.2840198, 3.34213087, 10.6785287, 0.00348330866, -1.38356742,\n        17.4541616, 10.1452035, 10.9590824, 0.00364568909, -2.26121664, 95.7845597, 8.32749963, 11.1111667, 0.0129342121, 0.581430335, 87.0571985, 10.7235134, 11.2394071, 0.00610708916, -0.645315045,\n        39.0285699, 0.229006833, 11.4153866, 0.167664503, 0.366204665, 0.022259311, 5.57697504, 11.5405163, 0.00704396619, -1.15793975, 87.0598265, 20.8662231, 11.9813027, 0.00556434659, -0.695367276,\n        71.2681267, 0.325596698, 11.997491, 0.0976776189, -2.17502709, 104.528681, 17.9283849, 12.0242749, 0.00459531489, 0.160759911, 47.001345, 0.214285714, 12.033164, 0.118688456, 1.53858284,\n        95.7678862, 7.86186826, 12.2687017, 0.00155193597, 2.1004186, 17.500218, 3.93615841, 12.3227895, 0.00851220719, -2.43670787, 28.3424764, 1.62697352, 12.4197777, 0.0103306802, 2.01098671,\n        52.2338074, 9.77277047, 12.4610133, 0.00220584468, -1.79842741, 17.2185975, 0.498895365, 12.7339482, 0.0246718693, 1.45470755, 95.7662182, 18.0546725, 12.9989072, 0.00739471566, -1.00509532,\n        80.7773348, 0.218393258, 13.1345872, 0.0181990099, 0.916665448, 105.269627, 0.60618589, 13.1643068, 0.0124571399, -0.555246987, 69.6648198, 14.1927694, 13.195448, 0.0065708303, -2.00775185,\n        63.0708524, 0.311859703, 13.3342388, 0.0792674841, 1.14527963, 0.0221513865, 31.7839175, 13.3910814, 0.00165870398, 0.0184576751, 43.5265365, 6.12397533, 13.479028, 0.00337953545, -2.16470383,\n        69.6765322, 46.8038944, 13.5319601, 0.000839390773, 0.889231099, 118.623579, 1.90530676, 13.8261038, 0.00516870643, 0.922033305, 0.043822086, 35.3819623, 14.0454291, 0.00169409894, 0.524160284,\n        60.9306963, 10.54921, 14.3192954, 0.00348039456, -1.84781811, 6.58824396, 1.10516499, 14.4542763, 0.00421756325, 0.798151167, 136.510476, 0.262440994, 14.6871143, 0.00866871529, 1.48431916,\n        130.575712, 1.21907275, 14.8276058, 0.0106120847, -2.52219096, 95.3470972, 0.22673641, 14.9049986, 0.0248138788, 2.4587468, 55.0363101, 0.2349348, 14.9931609, 0.114297401, 1.07062042,\n        110.785265, 4.66954606, 15.0775993, 0.00475066233, -2.33271136, 65.1982502, 1.63726118, 15.1487143, 0.00650650726, -1.50743303, 69.6431629, 48.8927707, 15.1610142, 0.00224902753, 0.0481593796,\n        17.3194676, 2.70013259, 15.3212032, 0.0077082699, 0.928742847, 43.5330188, 10.8845147, 15.3561072, 0.0010070478, -1.43806354, 87.0305231, 11.2406026, 15.6238316, 0.00102151199, -1.30413439,\n        34.8385578, 22.9624761, 15.9244876, 0.00148759637, 0.639983476, 40.8887315, 0.239829172, 15.9654752, 0.0175966419, -2.87437564, 123.576912, 0.61832022, 15.9893119, 0.0117361622, -1.61064947,\n        104.492473, 30.3254294, 16.0568262, 0.00372158277, -1.95015766, 114.044235, 0.448106038, 16.1026887, 0.00894835015, -1.62010263, 0.013113841, 19.6158275, 16.1432157, 0.00235195076, 1.44561891,\n        91.4135842, 5.6052961, 16.8710737, 0.00164111603, -1.24927395, 87.2409685, 0.521600473, 16.8828614, 0.0282390064, -0.0887088274, 34.8449376, 6.76190876, 16.9985576, 0.00526381845, -0.407247824,\n        65.8951642, 0.252922563, 17.0360671, 0.0100797835, -0.301648281, 74.3596152, 0.613244414, 17.0944519, 0.00942392548, 2.68278985, 87.0594927, 21.7219442, 17.1093608, 0.00297547654, -2.22509396,\n        34.8367139, 5.7647909, 17.2190898, 0.00466232616, -3.0220693, 99.6492731, 0.594345245, 17.282203, 0.00298639605, -0.000529489124, 127.402253, 0.62595508, 17.6085587, 0.00802600882, 2.59878973,\n        52.2887456, 3.46344386, 17.7113991, 0.00238686188, 0.927474137, 120.972815, 0.214320487, 17.8803196, 0.0259996533, -1.38609475, 104.502746, 40.3840371, 18.0235685, 0.00264300713, 3.12437269,\n        13.0995768, 5.44685273, 18.0931891, 0.00106909247, 2.66471786, 25.5089383, 0.387132012, 18.2004725, 0.00687209256, -2.60739462, 89.1919008, 3.47236261, 18.731, 0.00435749225, -1.80194474,\n        34.82901, 25.4022846, 18.8840286, 0.000912883052, 3.05822665, 34.850942, 9.40002183, 19.0949528, 0.00141776404, 1.98083076, 84.4931449, 0.242442746, 19.0984861, 0.0134505316, 2.83148435,\n        104.460849, 14.6271754, 19.107376, 0.00120737152, -0.942022864, 72.1422309, 0.585531982, 19.3769424, 0.00693058578, -0.148971225, 65.2172359, 5.87376561, 19.5046789, 0.000858776667, 3.08738552,\n        104.485577, 19.075929, 19.9375488, 0.000437897813, 0.47086955, 17.3924998, 2.91012558, 19.9527874, 0.00149391419, 0.450540605, 69.6676514, 25.9008641, 20.1406569, 0.00125596831, 0.321854403,\n        1.804898, 0.612898464, 20.3167302, 0.00205922769, 1.98155114, 69.6605728, 31.7819043, 20.8309455, 0.000587843165, -0.505224632, 115.67545, 0.277324832, 20.9943978, 0.00955423975, 2.04438429,\n        121.910833, 12.0987825, 21.144645, 0.00133532196, -1.44877888, 52.230185, 5.64001036, 21.4317711, 0.000970870853, 2.71613446, 120.797003, 0.549506122, 21.6524507, 0.0121496571, 0.213077773,\n        36.027138, 0.883640573, 21.655643, 0.00258310651, -2.57618019, 79.1929124, 0.243239303, 21.7368653, 0.0311437351, 2.37977858, 130.25822, 0.975132691, 21.7497633, 0.00565414328, -0.431423172,\n        104.488927, 18.0707226, 22.1633414, 0.00154635734, 0.77084914, 69.6525059, 28.5881729, 22.3537981, 0.000441078617, -0.0960938794, 28.5833503, 0.222366588, 22.3871271, 0.00403283841, -2.26047411,\n        137.177072, 1.19506236, 22.4819204, 0.00472110311, -1.69252032, 69.6642333, 51.7006803, 22.7140085, 0.000286916027, 0.940426907, 104.470153, 11.0495341, 23.0338972, 0.00164370467, -1.16230142,\n        88.4528622, 0.289044887, 23.0762533, 0.00400892283, 0.263940161, 30.5057857, 6.05167105, 23.2945101, 0.000946623716, -0.268115373, 78.4499095, 5.01098908, 23.6826005, 0.000917646796, 0.863168032,\n        17.4043384, 21.6188355, 23.7985079, 0.000452158308, 3.04081632, 71.2000563, 0.214285714, 24.1385311, 0.0635175239, -0.117618103, 108.864698, 2.82753192, 24.3510779, 0.00139175301, -2.34494436,\n        87.2610971, 0.214285714, 24.4705783, 0.0161516263, 1.17760546, 128.973278, 0.357933886, 24.5476896, 0.0145738951, 2.65840929, 63.0808239, 0.238420246, 24.5688227, 0.0630091838, -1.91818354,\n        30.5195288, 7.32685479, 24.5953097, 0.000631292302, -2.55998943, 94.2926073, 0.306297699, 24.6120864, 0.00328522162, -2.18938596, 55.4834795, 0.214285714, 25.149228, 0.0141418355, 1.33089136,\n        46.9814772, 0.214285714, 25.1960444, 0.0586920729, -1.06768945, 60.9063285, 0.806746106, 25.3193677, 0.00176978832, 1.99978899, 73.994206, 8.04498235, 25.5506007, 0.000464049219, 2.39903438,\n        100.141439, 6.43041755, 25.6914116, 0.00079539112, 1.80305081, 50.1651693, 1.15433459, 25.9166543, 0.00201812749, 1.84386638, 34.8275703, 9.26227344, 26.1237065, 0.000487744415, 0.324539396,\n        38.9376599, 0.258717024, 26.3592274, 0.0191397724, 0.667385613, 125.189054, 0.979479618, 26.394133, 0.00294458639, -0.367464679, 69.6895132, 10.1985399, 26.4845137, 0.00069074218, 0.421801047,\n        34.8316619, 15.4212996, 26.7939447, 0.000332081363, 2.11396258, 118.204768, 0.324376229, 26.8593, 0.00443900817, -2.28246971, 106.723889, 1.51395348, 27.0836167, 0.00165499611, 2.68463168,\n        82.7003331, 6.02142028, 27.1996837, 0.000691830904, 0.298076172, 26.1318883, 7.20057242, 27.3329009, 0.000358105644, -2.66043248, 74.0214538, 3.84766956, 27.6806343, 0.000778339022, 0.517169091,\n        121.907462, 6.31100198, 27.9422226, 0.00222101131, 2.13182328, 91.2208396, 0.934706034, 28.0905362, 0.00311969299, 0.0229810749, 104.499782, 44.1597709, 28.1204899, 0.000515355602, 2.30635966,\n        57.6623909, 0.864614909, 28.6364563, 0.00148073823, 1.27566744, 106.68272, 1.60377408, 28.9346514, 0.000788037439, -1.53720015, 92.0313536, 0.227744661, 30.1382367, 0.00318062551, 1.902742,\n        55.0124597, 0.214285714, 30.4147447, 0.0574123426, 2.84201052, 104.488263, 17.1335647, 32.132466, 0.000619426415, -1.84785723, 50.1118284, 1.7993495, 32.3921582, 0.000886386805, 2.1432905,\n        87.0765201, 21.0998696, 33.0778583, 0.000291043227, 2.57333774, 34.8226013, 6.13351356, 33.1025907, 0.000403113782, 2.83415504, 63.8352289, 0.214285714, 33.4498324, 0.0028826281, -2.53700449,\n        100.601365, 0.230039561, 33.8040027, 0.0024505131, 1.8946941, 79.1444012, 0.214285714, 33.8615538, 0.00905621284, -1.50227223, 69.6572956, 22.5513338, 33.9339066, 0.000287231764, 1.24100072,\n        104.489701, 24.9042321, 35.1258568, 0.00021015756, -1.93987543, 34.833468, 7.76489478, 35.2400245, 0.000483931384, -2.76501355, 121.565473, 0.233912546, 35.4464833, 0.00721797576, 3.02904106,\n        129.527281, 0.223720935, 35.9512875, 0.00952590589, 0.0411361913, 87.0722622, 7.48201472, 36.1571145, 0.000497691237, -1.38316769, 71.1642794, 0.365179199, 37.3061654, 0.0101339683, 2.32024788,\n        65.4870464, 0.214285714, 37.390327, 0.00211060666, 0.824922243, 53.3986003, 0.4960331, 37.9984151, 0.00167287923, 2.45449707, 108.867979, 1.82948566, 38.0231721, 0.00064917209, 2.10463126,\n        38.8804606, 0.228868527, 38.8283157, 0.00386810142, 0.949042065, 119.890202, 0.309678406, 39.8156917, 0.00269354179, 1.62354265, 63.0250058, 0.216361383, 39.9518135, 0.0253432744, -0.573720028,\n        46.9383868, 0.214285714, 41.8565959, 0.024821299, 1.40990975, 71.9064523, 0.326268659, 42.5311387, 0.00160200205, -1.45529265, 54.5635295, 0.214285714, 45.6505542, 0.00826340629, 1.5509258,\n        71.0833288, 0.214285714, 47.4530613, 0.0103983724, 1.44533371, 62.9169999, 0.216014416, 48.1196788, 0.00611624601, 1.26562308, 54.9729423, 0.214285714, 49.1697755, 0.0256385496, 0.537180283,\n        46.6938435, 0.214285714, 51.0365768, 0.00563262768, -0.799648161, 63.3172075, 0.214285714, 53.1874529, 0.00852927934, -0.500035118, 0, 0.214285714, 53.4764558, 0.00640248793, -2.05678071\n    ],\n    // Articulation 7\n    #[\n        65.5304051, 4.26458301, 0.702842833, 0.132460933, 1.56593466, 80.5216858, 0.432559989, 0.75527011, 0.169135421, -0.435194742, 90.0035214, 2.20062524, 0.75842797, 0.093754565, 2.15942931,\n        79.4823404, 3.38299765, 0.764708553, 0.101561344, -2.4981508, 37.5561012, 2.56525165, 0.800938102, 0.115106818, -2.90319358, 163.26018, 0.805862173, 0.805028112, 0.0149720965, -1.8591973,\n        152.086811, 5.81018364, 0.821537595, 0.0180913032, -2.938723, 40.4953883, 0.544484146, 0.828048055, 0.0915564456, 0.122227426, 163.2054, 0.681456661, 0.873709073, 0.0154732036, 1.7658864,\n        123.33033, 42.2032531, 0.920538744, 0.0512362885, -0.935973182, 70.7973585, 35.0685679, 0.984796369, 0.053478465, 2.11472821, 73.827656, 0.561392215, 0.985765694, 0.0399102873, 2.54004056,\n        43.955677, 2.23446412, 1.10287539, 0.101546617, 2.09928227, 54.634432, 0.383001138, 1.34629936, 0.15570372, 2.81633617, 20.698963, 10.443951, 1.5940028, 0.0261990688, -3.04222352,\n        112.726909, 3.40203401, 2.05470702, 0.075772866, -1.07165282, 52.1148032, 1.64037524, 2.36334221, 0.112789437, -0.494238576, 58.1058213, 0.294529001, 2.47628451, 0.0689666912, -1.69514664,\n        75.2730199, 0.750843402, 3.16005386, 0.127880807, -0.236350781, 9.40958161, 0.689763769, 3.37857807, 0.0839442804, -1.24934501, 140.841668, 1.23330739, 4.39297406, 0.048586664, 1.31634604,\n        132.178965, 1.05215452, 4.40983882, 0.109617945, -0.400142898, 139.648922, 1.04153527, 4.5910665, 0.0498492923, 1.97747975, 32.1948911, 1.0967073, 4.59753518, 0.0655247961, -2.01087871,\n        162.978207, 1.43862324, 4.62592662, 0.0165988283, 0.0254397505, 119.040262, 0.430704698, 5.05985211, 0.11239017, 0.399669933, 5.80161099, 0.366738238, 5.19976469, 0.100472649, -0.476606043,\n        13.0853131, 0.516981952, 5.24500208, 0.0477040254, -0.809044181, 136.421409, 1.78823664, 5.47469655, 0.0329718453, 1.02687172, 162.914282, 1.301228, 5.67119995, 0.0167443993, -2.90770324,\n        25.8336546, 2.09371814, 5.71288736, 0.0352113816, 0.631619394, 91.1116433, 0.357787386, 5.76634035, 0.095401172, 0.817396679, 158.432389, 1.14539953, 5.89968764, 0.0929272352, -2.58929423,\n        104.427941, 0.399642172, 5.92440329, 0.0864836962, 2.77504257, 42.6394406, 0.525873583, 6.00967125, 0.125075148, -1.5206134, 46.7164992, 0.258998082, 6.1419477, 0.050082792, 2.57884222,\n        101.302146, 3.35547844, 6.47838951, 0.0204525195, 0.463820575, 112.34637, 0.335758984, 6.484562, 0.139444914, 2.7848295, 130.857663, 4.2916639, 6.68243811, 0.0303377989, -1.93002168,\n        29.2179708, 0.985872794, 7.14054697, 0.204561627, 1.44491857, 106.604559, 1.01623906, 7.18285217, 0.138804541, 0.653793713, 144.800459, 1.31901145, 8.04424711, 0.0440733274, -2.16556503,\n        152.354986, 6.55110188, 8.12081705, 0.0102901371, -2.35079585, 2.86772598, 0.26232809, 8.30497992, 0.0634324186, 1.04157208, 56.255972, 0.926013415, 8.70076374, 0.0807066108, 1.28659855,\n        65.4694776, 0.719452352, 8.82174087, 0.0500768212, 1.01963387, 1.29671303, 0.902147169, 8.88391405, 0.0323436702, -0.332232022, 82.8535792, 3.35592778, 9.1131279, 0.0333823553, 1.45255129,\n        68.9296073, 0.455580626, 9.39696923, 0.0337177826, 0.745863467, 16.7840656, 0.271700759, 9.51076181, 0.125953002, 3.0532038, 109.973123, 0.298377873, 10.1491468, 0.0964027219, 0.168871874,\n        34.269894, 0.465474144, 10.3760813, 0.0990866261, 0.820448257, 61.0994, 0.611080566, 10.5963782, 0.0263013147, -2.33849745, 130.637946, 12.7743667, 11.2793702, 0.0123998028, -0.561472075,\n        163.265306, 0.214285714, 11.3402201, 0.00867032875, 0.923375785, 152.499056, 4.2126387, 11.8825471, 0.0121737317, 0.839950093, 92.0740477, 0.378892537, 12.2670685, 0.0819555428, -1.60916232,\n        117.445255, 0.985689189, 12.6106709, 0.0796791731, 1.23779025, 122.059436, 0.735480448, 12.612818, 0.0282105924, 2.7975697, 152.350879, 7.8715252, 13.1953295, 0.0113099929, -2.41327232,\n        128.487948, 3.17680944, 13.6466247, 0.0111345503, -0.520731876, 147.935842, 1.59011914, 13.9125018, 0.0094624252, -1.18914822, 36.9645017, 0.526762493, 15.1454961, 0.0197896961, -1.14149148,\n        97.9710164, 0.431445478, 16.1223876, 0.0381391048, -2.07300152, 114.19977, 0.542218252, 16.2856657, 0.0234714349, 2.48825807, 137.05011, 10.0567653, 17.0172831, 0.00270827305, -1.45794298,\n        38.1799445, 0.475207703, 17.4311965, 0.0521132475, -0.112900911, 100.184859, 7.65474533, 17.6919484, 0.0100010091, 1.16513224, 52.2273494, 3.34332937, 17.8377611, 0.0218786894, -1.59126865,\n        130.697686, 16.1023396, 17.8738623, 0.0044016003, 0.596117456, 71.3276445, 1.59467709, 17.8784664, 0.016779404, -0.771425506, 156.723034, 4.01016983, 17.9181402, 0.0152897444, 1.99410872,\n        146.96491, 1.95646834, 17.9269347, 0.0103387939, 0.946483971, 8.69086619, 24.8224909, 18.1656502, 0.0181017097, -2.77741552, 24.0997067, 1.62605776, 18.4578309, 0.034346684, -1.57062727,\n        48.5254746, 0.440614841, 18.8583407, 0.0329379758, 2.58612873, 60.1676685, 1.44759096, 19.0654396, 0.0208783103, 2.68511015, 94.3720811, 0.471864514, 19.4537646, 0.00307103104, -1.90331351,\n        87.0524671, 0.717318627, 19.4862193, 0.0425401607, -2.40384158, 34.8728798, 13.9608403, 19.6273337, 0.00732182804, 2.83867431, 106.139837, 0.269249281, 20.0075283, 0.0780727237, 1.40072199,\n        19.6624049, 0.44705651, 20.4187961, 0.0215756663, 1.39690966, 131.721359, 0.49921714, 20.8763214, 0.0503413836, 0.360825717, 69.6922583, 51.7006803, 21.5068283, 0.00748561259, 3.07136363,\n        108.74642, 0.324355796, 21.9357259, 0.00774313266, -1.25645804, 17.3632825, 19.4711529, 22.5040446, 0.00132005975, 2.3625243, 66.1439626, 1.23139321, 22.5832543, 0.0225849467, 0.874193436,\n        156.730733, 3.75358231, 22.8463154, 0.00826582282, -1.46797884, 143.306457, 0.214285714, 23.0714842, 0.0121072279, -0.452738761, 140.880448, 1.03622253, 24.2878777, 0.0135303209, 0.235721936,\n        34.8397864, 49.5210785, 24.3500062, 0.00731268961, -0.0360649679, 89.2706616, 0.914563604, 24.4573717, 0.014254186, -1.70950581, 17.2151728, 3.63850863, 24.7518538, 0.0121683175, 1.42355749,\n        82.7706079, 7.09688109, 25.1813516, 0.00361645775, -0.323932242, 128.441684, 1.49852858, 25.5458121, 0.00987902929, 0.215773377, 34.8453815, 40.713854, 27.3388718, 0.00488011688, 2.24373587,\n        156.731444, 0.914285714, 27.4541378, 0.00809641286, 1.69073162, 26.4614437, 3.7124271, 27.6513648, 0.00493241186, 3.12259079, 123.601507, 0.522069159, 27.7226268, 0.0175388404, 1.84975075,\n        9.99556801, 2.86184727, 28.3097334, 0.00654434954, -2.36318738, 73.9608016, 1.53311591, 28.5600187, 0.00802502692, 2.99077887, 14.6982046, 0.214285714, 29.2160101, 0.0193098438, 0.0902743862,\n        28.866443, 0.214420288, 29.9639466, 0.101782377, 1.31094805, 34.8440823, 44.8043462, 30.4755629, 0.00511360158, 2.16149908, 93.0616388, 0.370579924, 30.4846875, 0.0261698014, 0.826225454,\n        143.673393, 4.84655445, 30.5551344, 0.0060353682, 1.77683764, 139.319293, 22.1591762, 30.7316454, 0.000899827505, 2.14651305, 134.570774, 0.486700033, 31.0354029, 0.00923265757, 1.46254299,\n        17.3151985, 0.455886975, 31.042453, 0.0435049542, 1.73953837, 0.0250559043, 42.5411563, 31.183734, 0.00361000638, -2.17197049, 95.8928048, 0.232401323, 31.6412724, 0.0366607078, 1.74492594,\n        69.6857787, 48.7259809, 32.4196392, 0.000409341372, -0.851191958, 121.929685, 8.56234265, 32.534013, 0.00219348096, 1.73323837, 0.002942376, 20.1446914, 32.7961464, 0.000819297289, 1.49995813,\n        69.6833444, 38.3485189, 33.4662992, 0.00430082501, 0.470099947, 51.1943086, 0.214285714, 33.9211779, 0.0221473384, -1.30783164, 87.0575682, 9.50871035, 34.1204235, 0.00730294458, -2.5270228,\n        0.025687847, 0.315470079, 34.2187357, 0.0298009626, -1.80391697, 147.734164, 1.7003266, 34.7990956, 0.00995110501, 2.78310175, 121.788893, 0.399819823, 34.8756173, 0.0184610841, 0.536759395,\n        78.9914474, 0.214285714, 35.0157363, 0.0128358717, -3.02183932, 65.2639023, 3.473694, 35.1503264, 0.00195036137, 1.61401451, 17.445055, 42.7369369, 35.1666087, 0.00130175566, -1.45768912,\n        98.7021186, 0.457724153, 35.1953576, 0.0221135893, 0.110960637, 52.1845814, 13.8587832, 36.3248842, 0.00328022945, -1.13180076, 69.64379, 48.1048834, 36.9618579, 0.00132104456, 0.447732347,\n        8.75226231, 29.7845066, 37.5157462, 0.00352515006, -2.69430311, 102.258141, 5.48730789, 38.1223413, 0.00196881081, 2.16367848, 69.6717665, 22.5703759, 38.4162798, 0.000803800691, -1.22452591,\n        32.6674071, 2.47118203, 39.4154226, 0.00800958319, -1.75588963, 69.6650626, 12.7572741, 39.8582186, 0.00130957443, 1.55458713, 130.614724, 10.0060837, 40.539095, 0.00264459371, -0.890538481,\n        60.926275, 16.5442177, 40.8087457, 0.00041562503, 2.31732959, 50.2113792, 1.59662751, 41.2371851, 0.00936301387, 0.614428358, 8.72369222, 15.7828231, 41.3347471, 0.00184251949, -0.787504067,\n        113.269489, 2.90569323, 41.7099984, 0.00413941136, 0.517862521, 141.518214, 2.45052457, 42.1898195, 0.00465233191, 2.93519943, 69.6859317, 51.7006803, 42.8212082, 0.000560358632, -0.692869638,\n        85.5414168, 1.22675331, 42.9906192, 0.00753720659, -1.52114693, 69.6431386, 26.1713946, 43.6905776, 0.00309036522, -0.628136017, 47.9261364, 2.70061162, 44.8178561, 0.00341563917, -1.28525554,\n        80.2048875, 0.270538657, 45.0602447, 0.037566532, -2.91126153, 137.146107, 0.683146284, 45.2958161, 0.00760787323, 2.09598096, 69.6434455, 8.93627223, 46.2289362, 0.00136226251, -2.28444832,\n        0.00781418774, 13.1813878, 46.2586599, 0.00254674786, -3.09178859, 104.376355, 2.54821548, 46.5163459, 0.00532066089, 0.70051866, 27.9234643, 0.385312794, 46.6282139, 0.0172539756, -2.75003366,\n        125.806703, 0.269889336, 46.6740359, 0.00652359128, 1.85423569, 54.3903231, 0.214285714, 47.6976529, 0.0652800153, 2.09485847, 69.6381273, 51.7006803, 48.0190937, 0.000779408415, -1.49186273,\n        113.166272, 12.18019, 48.3009488, 0.00253445295, 2.34486439, 34.861391, 47.0649372, 48.6368487, 0.00196790748, -0.465621177, 34.8306464, 11.1607404, 49.1831733, 0.00253263293, -2.97933097,\n        87.0644874, 19.7536845, 49.3372903, 0.00249075567, -0.0529490284, 34.8417915, 3.26965647, 49.3375209, 0.00326896796, 2.6538997, 34.7838303, 34.886976, 49.8031517, 0.00150448157, 1.5228341,\n        117.754341, 0.442217907, 51.7295017, 0.00788353307, 2.31796268, 87.0728635, 39.4447243, 51.8867939, 0.00114909016, -2.91381459, 4.31821535, 4.92591139, 52.0717782, 0.001920289, -0.12531185,\n        87.0849765, 14.4084596, 52.6941705, 0.00163450071, -1.68187295, 34.8673947, 23.5298692, 53.0668167, 0.00121399506, 0.405073147, 23.7261448, 0.480265505, 53.0695446, 0.0234239479, 2.07758951,\n        121.882915, 4.50575222, 53.508495, 0.00259405347, 0.135297801, 34.7413959, 6.76591153, 53.5896345, 0.00369758127, -1.54628548, 108.859797, 1.87816685, 54.1788639, 0.00428602838, -0.485538629,\n        104.450775, 6.87072827, 54.517024, 0.00422986677, -0.0880735484, 34.8212623, 41.0932593, 55.167852, 0.00107327735, -0.991799129, 109.931957, 0.24389098, 55.5201128, 0.0131960335, -0.989610929,\n        34.8108627, 19.9783631, 56.3061368, 0.00133671232, 0.252271731, 0.0249641833, 25.2849529, 56.9743455, 0.000483342571, -2.85220969, 69.6537758, 19.9217043, 57.6577952, 0.00125246101, 0.38154468,\n        75.9822339, 0.214285714, 58.1778879, 0.00754489019, 0.124295533, 8.70843615, 51.7006803, 58.5398325, 0.00153560388, 1.72675034, 104.510836, 31.8971573, 58.5592218, 0.00119496492, -2.04257763,\n        104.49727, 35.8365978, 59.8483411, 0.000466904739, -2.55554457, 36.8038302, 0.214285714, 59.9519762, 0.0112233304, 2.62438247, 56.4936353, 2.3287748, 60.256162, 0.00545570487, 0.671450499,\n        26.1356428, 6.44341765, 60.2693371, 0.00140315457, -0.617187727, 87.0764882, 33.0884354, 61.0319019, 0.000292697808, 1.05885752, 104.492398, 51.7006803, 61.3417098, 0.000722735838, 1.98325041,\n        69.6713398, 13.3797159, 62.7287918, 0.000753329295, 0.126237969, 57.972524, 0.223248079, 62.7564483, 0.0180072766, 1.28104678, 17.4121431, 11.9432772, 62.8172779, 0.00235202235, -2.88485622,\n        99.7911933, 0.347398035, 63.1859909, 0.00538487164, -2.98965634, 104.478326, 51.7006803, 63.739226, 0.000462469666, -1.90777449, 21.4171415, 0.228731058, 64.5152934, 0.0139633307, 0.138211429,\n        69.6364608, 51.7006803, 65.5301818, 0.000475966761, 0.309404723, 47.866917, 0.750323753, 66.7462895, 0.0049929388, -0.873238082, 34.350698, 0.251904488, 66.9280656, 0.0169314762, -2.20784649,\n        130.610246, 8.37867005, 67.0800188, 0.00134224455, -1.03625179, 100.077492, 10.7718663, 67.141996, 0.00161731695, -1.20890535, 21.7768286, 5.66349507, 67.3767859, 0.00775436935, 2.6315858,\n        42.5569059, 0.747746859, 68.2394024, 0.00763144433, 1.04935292, 60.9617372, 15.7073517, 68.4772271, 0.000753991125, -0.716054079, 94.7734284, 0.987050276, 69.3153787, 0.00168193684, -2.89047741,\n        50.4557255, 0.580832247, 70.0213063, 0.0128241561, 1.50560051, 8.68454885, 3.64683936, 70.7277944, 0.00125084625, -0.671601056, 60.8270595, 0.957588126, 70.8834787, 0.00232560295, 3.07170686,\n        117.545706, 8.27210884, 71.3798704, 0.000535898605, -1.01847118, 107.428133, 1.11804344, 71.7638968, 0.00245000641, 2.65549256, 23.8962728, 0.79047627, 71.9470338, 0.0453554346, -1.90493742,\n        77.4170865, 0.233644709, 73.0210731, 0.00545368768, 1.40817668, 65.3086211, 6.91828848, 73.0363875, 0.00153863234, -0.627480331, 86.9838243, 1.68520005, 73.3928603, 0.00275660916, -0.0797340275,\n        63.3737262, 0.300821308, 73.4659453, 0.00679790931, -2.79928583, 4.42701609, 0.527593917, 73.5024387, 0.0019781107, -1.42027003, 69.7007398, 27.751533, 73.5133528, 0.00118768332, 1.19544103,\n        0.045312093, 4.13605442, 74.8930185, 0.00108071227, 0.507831707, 32.7834156, 1.28906239, 75.0627842, 0.00908182039, -2.89103798, 28.3571837, 0.963757247, 75.2341515, 0.0199461647, -2.3880818,\n        34.8149128, 9.21658942, 75.2631909, 0.0040174935, 0.32424319, 54.4119152, 6.87911177, 75.7375977, 0.00196078127, -2.60470423, 117.607354, 2.58311248, 75.8582506, 0.0022874715, 0.839196843,\n        11.0465634, 0.48715201, 77.0946846, 0.0135790888, 0.211890578, 90.2390066, 0.261070436, 77.4870094, 0.0100635269, -0.670278411, 17.3677944, 2.00683441, 78.0509237, 0.00855089629, 1.40141177,\n        72.116161, 0.864497603, 78.3663255, 0.0028796241, -3.09188596, 12.0852364, 0.437564276, 78.7892132, 0.011283334, -1.45222181, 52.2544517, 10.3034326, 79.6737173, 0.00178620044, 1.83448118,\n        121.902349, 8.76546461, 80.7381883, 0.000780231646, -3.08828927, 82.7131578, 11.1617591, 81.7708059, 0.00158885015, -1.89643957, 43.5288733, 35.8962668, 81.9131234, 0.00120578307, -1.62448921,\n        89.0268287, 0.26666851, 83.2888182, 0.00190008957, 1.48309692, 102.478677, 0.238622301, 84.1591221, 0.00415109371, 0.44269315, 45.7264139, 2.44111608, 85.7895805, 0.00107806292, -0.64085975,\n        47.7972511, 0.482899442, 85.9565527, 0.0024931135, 2.35509323, 17.3098584, 4.24868379, 86.0105212, 0.00226663314, -0.0971400582, 113.211816, 7.38587224, 86.2701503, 0.000491395888, -1.04127842,\n        38.1477053, 3.79530344, 86.9945714, 0.000659628665, -1.64299795, 55.392738, 0.214285714, 87.3969495, 0.00330622559, 1.46906243, 15.2505316, 2.39646422, 88.0314087, 0.00303791212, -0.807542949,\n        96.6973899, 0.640195363, 88.096058, 0.00258220089, -0.995003737, 53.75949, 0.257121082, 88.6329775, 0.0072616981, -2.3611588, 87.0727343, 11.4645669, 88.856197, 0.000782330331, 1.06826692,\n        93.109097, 0.224334639, 90.751746, 0.00358443504, 1.02626037, 19.5789506, 0.357199886, 91.3757419, 0.00694966784, 1.1053579, 26.0261117, 0.805670289, 91.4993077, 0.00552689675, 1.4131583,\n        21.7678819, 5.58303608, 92.5676225, 0.00332450569, -1.8604855, 34.8300124, 51.7006803, 92.9769576, 0.000438970437, -0.0746330311, 107.726929, 0.386783094, 93.821019, 0.00264985662, 0.830841606,\n        87.0807765, 14.1692269, 94.5599356, 0.000502725278, 1.25306371, 26.1251357, 6.96183379, 95.3751606, 0.00141704487, -0.649680271, 52.2417273, 13.6772909, 96.4467287, 0.000387860345, -3.13894398,\n        69.662318, 29.3916219, 97.3126294, 0.000379571015, -2.98267602, 30.4458509, 3.2607564, 98.6061253, 0.0010929384, 2.85946874, 113.143121, 2.07239444, 98.8153134, 0.000842398979, -2.26369521,\n        80.1778329, 0.214285714, 99.7797627, 0.00880387197, 2.89470759, 0.00223783721, 46.3707011, 100.94831, 0.00023191736, -3.09865959, 100.056751, 0.726088264, 102.427813, 0.00184053044, 2.63994339,\n        34.8323098, 36.6774397, 102.789577, 0.000258171445, 2.55137391, 61.3598094, 0.51431926, 103.524395, 0.00118900633, 1.63818879, 95.8388862, 2.5509996, 104.658538, 0.00130223172, 2.16629065,\n        83.4827811, 0.214285714, 106.390529, 0.00341219855, 1.27220323, 69.6655865, 23.4804873, 107.43908, 0.000212978635, 2.23980358, 54.3024725, 0.214285714, 107.87803, 0.0209051387, -1.29897925,\n        48.9563762, 1.4722695, 108.818549, 0.000826867364, 0.810202454, 16.8127638, 0.884238581, 111.03967, 0.00162013085, -0.0427325791, 22.857292, 1.23074707, 112.857767, 0.000991172846, -1.05658689,\n        90.032015, 0.390718412, 117.922558, 0.00243319296, 2.85280655, 15.2493404, 2.58827454, 133.123601, 0.000535116501, 0.670336192, 28.0668752, 0.420838024, 133.256431, 0.00141810412, 2.27659503,\n        80.2610721, 0.280028626, 141.488669, 0.00249639507, 1.34293213, 54.2684983, 0.214285714, 158.851148, 0.0076842219, 2.47791459, 0, 0.214285714, 173.355201, 0.00443072616, 1.63753422\n    ],\n    // Articulation 8\n    #[\n        37.4326752, 2.25254161, 0.214652448, 0.130108022, -2.67216567, 147.619412, 0.711763458, 0.229778058, 0.0305675548, -1.06911566, 85.2711312, 0.607212652, 0.230548618, 0.0340863069, -2.98959183,\n        150.283583, 0.245358883, 0.29085923, 0.119110867, -1.95817349, 69.4125555, 43.7331835, 0.323502758, 0.0228710067, 0.916717264, 0.555931227, 34.2184402, 0.361216783, 0.0578095316, 0.385637681,\n        57.0961173, 0.626249084, 0.556605076, 0.188575386, 2.11633583, 115.616693, 0.233407838, 0.568166813, 0.0260500373, 0.600980166, 84.9473411, 21.9591088, 0.57867938, 0.00769181999, 3.05006537,\n        50.0529689, 0.365020275, 0.595302763, 0.0319472067, 1.43405163, 62.7827331, 4.78860083, 0.603045836, 0.0273004169, -0.60157696, 140.448879, 0.490358355, 0.710384981, 0.0741884594, 0.955268134,\n        75.1288034, 0.720266119, 0.894256648, 0.12626431, -1.79760829, 129.444143, 3.5601603, 0.937221876, 0.0248125686, 1.68027656, 156.354358, 10.5645126, 0.990104673, 0.00821641383, -2.50992269,\n        69.7954813, 47.194158, 1.00996669, 0.0583393361, 2.57613968, 156.57772, 9.13847131, 1.01992321, 0.00656966613, 0.194413948, 109.970344, 1.68257336, 1.11706318, 0.0202545828, -0.321830679,\n        34.5228876, 13.3468436, 1.15812506, 0.0327323507, -0.138385453, 157.126224, 23.0894938, 1.17944859, 0.00917311649, 0.0111339441, 6.52849965, 0.68733897, 1.31940818, 0.182602024, -0.014303613,\n        20.2194487, 0.500461212, 1.32225581, 0.0695726555, -0.446376462, 157.697701, 4.21981717, 1.3427948, 0.00764279225, -0.486854755, 14.9821208, 0.644451467, 1.59367639, 0.176259504, 0.840357935,\n        69.4970979, 49.78775, 1.95664169, 0.0410854332, -2.43215472, 34.7959776, 23.5446185, 2.03269549, 0.0930272596, -1.05090278, 0.174349654, 49.3367231, 2.20756038, 0.0150241903, 0.904104244,\n        11.1900404, 0.260256366, 2.66213335, 0.0816498363, -2.34517981, 34.9031171, 48.8191546, 2.67823459, 0.00943962099, -0.985167692, 105.891921, 0.369876382, 2.74606908, 0.0984086452, 0.639277064,\n        148.762347, 1.29366105, 2.82621519, 0.0359277725, -1.28133539, 151.640306, 0.372676353, 2.86629162, 0.0691508594, -2.26128549, 69.576697, 43.9255579, 2.95506227, 0.0509016926, -0.590115607,\n        134.214033, 0.968669755, 2.98314648, 0.116026782, -2.53263474, 154.529542, 0.792646029, 3.00172899, 0.0393399853, 1.41618118, 34.7472419, 15.4718358, 3.04848056, 0.0640799077, 0.884603087,\n        54.5117336, 0.921648177, 3.32712866, 0.0588676458, -0.247558673, 104.537133, 47.0490351, 3.46080975, 0.0114395328, -2.55557856, 92.2984576, 2.27844511, 3.5719439, 0.0200159357, -0.875454867,\n        52.2285949, 13.4049676, 3.61606801, 0.00982524762, 0.444245073, 117.618744, 1.67819549, 3.68901157, 0.0614283161, -1.07306385, 15.9618789, 0.335513336, 3.70316924, 0.0406963474, 0.597909157,\n        4.49158351, 9.49278149, 3.78116722, 0.00989961374, -1.4144586, 135.193627, 3.06153211, 3.79386601, 0.0677535179, -1.60010828, 143.026493, 1.25924727, 3.82118631, 0.121406347, 3.09518506,\n        69.6077954, 49.2483459, 3.95783198, 0.0410387316, 1.29636671, 25.9093022, 13.2607102, 4.00901346, 0.0423883082, -2.29023589, 87.4341067, 0.246511377, 4.01097172, 0.0772213257, 1.09220785,\n        136.198499, 0.300730956, 4.0802285, 0.113613707, 2.37682616, 79.3519583, 0.665732259, 4.21753028, 0.0233302182, 1.61495071, 142.20517, 0.710042977, 4.22395765, 0.139780467, 1.14509355,\n        122.857918, 0.29489594, 4.24715497, 0.0322378182, -2.22867062, 146.358114, 0.450954181, 4.2804727, 0.0706949207, 1.83362472, 125.322873, 1.39778449, 4.29914991, 0.020784221, 1.65456633,\n        158.881549, 2.11626531, 4.70923344, 0.0168336379, -2.51262801, 158.861982, 2.44049897, 4.77636686, 0.0168690634, 2.36819096, 158.846606, 2.77910093, 4.8073624, 0.0171137966, -1.13992639,\n        158.835005, 3.08480752, 4.81974929, 0.017422456, -2.51080474, 69.6711093, 38.1628636, 4.97075055, 0.0235566539, -3.10643114, 34.5430061, 11.8891977, 5.0781019, 0.015215389, -1.85324164,\n        151.596984, 0.306699303, 5.07900223, 0.0624111202, -2.64968948, 99.3195545, 1.84595985, 5.16495661, 0.0447989241, 1.67449488, 160.106117, 0.419521796, 5.49149489, 0.0727004323, -1.37129673,\n        26.0910326, 6.30717748, 5.89151385, 0.00602700311, -0.306220863, 69.661917, 51.7006803, 5.99162246, 0.0228375527, -1.623568, 52.3184009, 12.2176343, 6.12427876, 0.0158454949, 0.0548898192,\n        132.379408, 0.324698278, 6.17496854, 0.0879168611, -1.35581513, 48.7622946, 0.543726671, 6.21302835, 0.108222573, 0.311682167, 13.8391124, 0.214285714, 6.31535451, 0.0413222131, 2.52025729,\n        91.7662828, 7.1725771, 6.3942379, 0.0134163815, 2.91862897, 0.0314854476, 17.8583128, 6.39859244, 0.00933109886, 3.01292582, 142.803137, 0.570680237, 6.43581483, 0.133712626, 0.919241714,\n        65.2994969, 0.214285714, 6.51624344, 0.0776810986, 2.82347163, 128.356386, 1.01172415, 6.76376508, 0.0118034598, 2.43370001, 151.512721, 0.496538442, 6.90331822, 0.0559385465, 2.75048512,\n        69.6295853, 30.5079198, 6.95206243, 0.0166425148, -0.842385408, 69.7175106, 40.1452216, 6.99964308, 0.0284403746, 0.905753013, 153.733785, 0.971823467, 7.12078392, 0.0390711083, -1.84350691,\n        69.687214, 33.5568813, 7.13765592, 0.0116716754, 3.0439455, 52.2171623, 22.601344, 7.31151809, 0.0124967813, 0.490135631, 45.2687395, 0.45568737, 7.42970993, 0.0408280806, -0.29460723,\n        22.1688578, 0.549388836, 7.50113882, 0.0227680999, 3.08183484, 87.1107529, 14.9015683, 7.59860222, 0.0023706091, 0.875761973, 69.6274457, 33.6605444, 7.6249556, 0.00446723684, 2.08304249,\n        111.952419, 0.435087076, 7.85501477, 0.0427616509, 1.49950402, 121.863961, 8.79066985, 7.95130465, 0.0147567815, 0.995732549, 4.33562154, 26.5298783, 7.96843252, 0.0071949996, 1.96910638,\n        69.6963381, 31.597724, 8.0042849, 0.021406163, -2.66360478, 157.786938, 0.388522775, 8.07052159, 0.0474031686, 2.6348945, 52.3333325, 23.7608119, 8.17531906, 0.0146825164, 3.01653766,\n        58.6515585, 4.91292711, 8.26781653, 0.018713841, 1.41135784, 12.7635683, 0.292731598, 8.29561586, 0.0232462013, -2.859897, 149.093303, 1.58001962, 8.3059781, 0.0235748239, 1.76430476,\n        140.685103, 0.840255919, 8.3650485, 0.0661575831, -2.22466715, 151.273446, 0.468366595, 8.36642694, 0.0521864205, -0.872932125, 160.703874, 1.55621395, 8.63855519, 0.0111999059, 0.14249036,\n        78.2608457, 2.7077321, 8.87881693, 0.0193278107, 1.30421653, 52.2749161, 25.2250649, 9.06730377, 0.0159561988, -1.90252893, 113.357378, 10.8229126, 9.24464426, 0.0109680232, 2.77526194,\n        126.267098, 14.4651328, 9.2482558, 0.0177216051, -0.818391033, 158.050866, 0.217305485, 9.28305125, 0.0664232299, -0.928262199, 36.7273466, 2.61539498, 9.39392466, 0.00842296432, -0.707241845,\n        26.8417721, 1.15593743, 9.45680906, 0.0210833244, -1.24635491, 68.296008, 0.4294619, 9.67711898, 0.0592939175, -2.1714673, 104.52733, 32.4183119, 9.73019518, 0.000872239539, 2.85212219,\n        8.58406873, 0.788287272, 9.76298777, 0.0198401071, 1.82073211, 161.051942, 4.13605442, 9.87294378, 0.0131093483, -3.09525329, 104.486413, 30.0017674, 9.94637979, 0.0115986194, -0.507527495,\n        47.6529631, 0.214285714, 9.97867193, 0.133178167, -1.63657883, 104.50256, 30.6048502, 10.1212867, 0.00820036091, -2.94824993, 134.398148, 0.369171177, 10.1720549, 0.0409119757, 0.116056981,\n        41.1863836, 0.6048241, 10.3083009, 0.00581229077, -0.709045292, 54.6008987, 2.30769388, 10.4057723, 0.0175303936, 0.480654048, 39.0744265, 0.214285714, 10.4095706, 0.104889666, -2.20058541,\n        160.984643, 3.28162788, 10.4930909, 0.0131240079, -0.282396442, 76.0138722, 0.502590999, 10.5935995, 0.0277833627, -2.18590102, 161.237987, 3.94409139, 10.6022626, 0.0129512037, -2.55684434,\n        100.176541, 0.214285714, 10.8803818, 0.0361041247, 1.22459307, 78.4440742, 20.8240531, 11.0212492, 0.012708297, -2.56446001, 130.605609, 17.9345792, 11.0533518, 0.00979998092, -2.01110746,\n        28.2096808, 0.249319318, 11.1146271, 0.0235819689, -0.724488423, 50.4026757, 0.838851615, 11.1590664, 0.0164678346, 0.146023244, 2.85147462, 0.720416366, 11.2365528, 0.0174740708, -1.90281678,\n        95.8129689, 18.6389665, 11.5093913, 0.00362333347, 0.94996228, 19.7202386, 0.569879884, 11.5148128, 0.0132921477, -2.82407495, 129.446952, 1.21201997, 11.5548662, 0.00543063341, 2.23615591,\n        149.030661, 1.10470301, 11.5645579, 0.0232471593, -1.46467372, 116.235358, 0.398079462, 11.6943732, 0.0512030172, 1.09377908, 151.281925, 0.248949002, 11.7521591, 0.0260315021, 0.27337049,\n        35.0416753, 2.50376791, 11.7754391, 0.00512644173, -2.41384307, 81.9916832, 0.255150591, 11.8018223, 0.0904374336, 1.85987213, 121.879402, 14.5273107, 11.9619903, 0.0102078464, -1.89133612,\n        69.6803287, 26.5641911, 12.0323141, 0.00623694444, 0.985886232, 87.0281766, 51.7006803, 12.2566739, 0.00248767073, 1.76906599, 8.72111483, 0.678393421, 12.2867266, 0.0217828044, 1.72790913,\n        149.335246, 0.457142857, 12.3774415, 0.0228912692, 1.35829836, 107.839531, 0.321716394, 12.5370101, 0.0455410371, 2.3458706, 138.288646, 7.41439001, 12.584078, 0.00472522692, -0.476819161,\n        156.818269, 12.1494196, 12.8364911, 0.00978700321, 0.7484927, 73.3290731, 0.363315991, 12.8874432, 0.083973061, -0.662025507, 21.7878274, 0.411059129, 12.9551708, 0.00675079081, -2.20621462,\n        87.1004838, 29.3461632, 12.9638288, 0.00739271585, 0.322139561, 90.7069169, 0.27046491, 13.0602663, 0.0680621346, 1.06834112, 156.671983, 6.78232535, 13.134855, 0.00970109612, -0.670782663,\n        25.6195285, 0.554758279, 13.1658844, 0.0109021855, 0.889674461, 0.0610428538, 1.71276284, 13.3085052, 0.00986579253, -1.79043887, 104.448709, 7.33025194, 13.3233226, 0.00173934883, 0.314661454,\n        85.0060733, 0.815066826, 13.4268194, 0.0285272877, 1.50322345, 113.196456, 13.9800928, 13.9243338, 0.00807387694, 2.74155545, 125.261646, 1.09639544, 14.0115103, 0.0174618982, -1.2305552,\n        30.4813677, 6.9137099, 14.1949558, 0.00215296646, -2.57851001, 85.7111727, 0.224571259, 14.2599996, 0.0485467996, 2.92763491, 118.504298, 1.64471849, 14.4447768, 0.0057169009, -0.36987465,\n        69.1966674, 1.66562063, 14.7610482, 0.00632634393, -2.67833739, 138.808674, 0.804166855, 14.8113496, 0.0138847988, 1.87508821, 130.500147, 1.06149709, 14.8586183, 0.0128843706, 2.72834613,\n        80.3335326, 0.487433392, 14.9901898, 0.0107385614, 2.23601797, 34.7584182, 2.21766522, 15.5745139, 0.00561482048, -2.83274647, 77.8591084, 0.233430559, 15.9340799, 0.00802700722, -2.89618712,\n        43.327135, 3.35953774, 16.0786005, 0.00484047072, 2.93214586, 87.0647524, 37.9888265, 16.0852629, 0.00195458214, 0.185498382, 13.0974727, 7.16054549, 16.1107287, 0.00200445217, -1.36058802,\n        87.0501123, 51.7006803, 16.2197122, 0.00114409754, 1.17875578, 111.164037, 1.81092294, 16.2827524, 0.0077120271, -2.07759757, 99.2816471, 0.336248099, 16.8790359, 0.0321286607, -1.20933347,\n        95.8184195, 8.57822728, 16.911246, 0.0064605142, -2.34445131, 130.62988, 10.0635601, 16.9457892, 0.00200715924, 2.68120105, 64.7056689, 0.214285714, 17.0358249, 0.0726255942, -2.59706822,\n        56.1292744, 0.21484104, 17.0522464, 0.10620463, -2.94295147, 74.0266187, 9.25993943, 17.0750765, 0.00553958272, -1.5897199, 30.363975, 8.45076383, 17.1254364, 0.00166961265, 0.659270343,\n        104.492639, 39.5039379, 17.3651539, 0.00115476162, -0.857242124, 0.0139238668, 51.6702828, 17.8108912, 0.00140022776, 2.91342812, 53.0797478, 0.329398687, 17.8363681, 0.00944518668, -2.67365775,\n        69.6520704, 20.246942, 17.8689526, 0.000842151223, 0.707993605, 130.613457, 12.5935952, 17.8976564, 0.00469588814, 1.48145674, 95.7614789, 15.2740915, 18.2069044, 0.00180914373, -2.60394631,\n        17.3923089, 7.97072158, 18.2654143, 0.00149302063, -1.34774468, 130.615007, 16.5442177, 18.2846808, 0.00136753482, 1.32396446, 69.661262, 51.7006803, 18.4870063, 0.000673897955, -0.988891012,\n        58.7511607, 0.959249066, 18.6069658, 0.00747508748, -1.47392958, 52.2732203, 45.8781866, 18.8145416, 0.000973595876, 0.68213111, 87.110899, 26.4567552, 19.0508898, 0.00283444817, 2.02275997,\n        69.6706786, 23.9776236, 19.3189986, 0.00149682048, 3.00856752, 34.8147237, 35.55804, 19.6230375, 0.000855388452, 2.70189193, 54.0605729, 0.699353816, 19.7732868, 0.0109774701, 1.14200651,\n        4.46210749, 1.43033811, 19.8435883, 0.0047695634, 0.944385121, 12.9858011, 16.4336883, 20.3237737, 0.000776066736, -2.41123342, 87.0791825, 43.338363, 20.7099951, 0.000565734054, -0.684531007,\n        34.8688679, 10.4502659, 21.035595, 0.00308507827, 1.44211646, 104.533574, 16.5516041, 21.0486836, 0.00132874363, 1.55633237, 26.1188887, 3.41437828, 21.4433568, 0.00298657756, 2.55019735,\n        87.0790107, 11.9153547, 21.7599611, 0.00149690545, 1.50765896, 100.116108, 3.8070331, 21.7669492, 0.00384227431, -2.05196535, 17.4100557, 7.0948872, 21.8919743, 0.0018213783, -1.72586966,\n        39.0335756, 2.0594337, 22.2789348, 0.00222065837, -1.90818496, 117.563445, 1.39843376, 22.7586966, 0.00433290457, 0.557350226, 76.3070929, 2.47828714, 22.8184048, 0.00341888539, -1.99945809,\n        104.494905, 27.1187055, 22.8539456, 0.000827727121, -1.55432856, 8.71121516, 6.5459621, 22.9373196, 0.00287930398, 0.257522147, 69.651557, 37.1960739, 23.548326, 0.00066937104, -1.22515573,\n        32.7775236, 2.52904336, 23.7265951, 0.00113109925, -1.42193154, 51.8010134, 0.667955568, 23.8107168, 0.00336185198, -0.707577678, 95.7581257, 17.8083936, 23.9409835, 0.00131322957, -3.03895216,\n        48.7077441, 0.227408102, 24.1090182, 0.011755635, 1.47799035, 47.5946436, 0.214285714, 24.2161138, 0.0591310797, -1.17199182, 34.8468453, 21.4286789, 24.4827569, 0.000671721072, -1.95050759,\n        0.0248253636, 26.3029842, 24.9313197, 0.00126413754, -2.46829193, 108.771406, 7.25954219, 24.9741279, 0.00234722054, 1.44938572, 74.0264437, 4.76077858, 25.5733169, 0.00163653805, -1.17409509,\n        22.2827845, 0.430339419, 25.6624056, 0.00384521095, -0.315199484, 60.8334864, 1.73184059, 25.7004402, 0.0152035135, -2.37067618, 73.3504193, 0.229343768, 25.7269724, 0.0499354822, 1.35153433,\n        104.50172, 14.8184171, 25.9062245, 0.00228328831, 2.89360312, 60.9577879, 2.81038763, 26.0218552, 0.0104683738, -0.990980301, 104.492612, 19.3702117, 26.1213078, 0.00035306097, -2.26325094,\n        0.00999089246, 14.4146046, 26.389824, 0.000889461505, -2.21047068, 27.1726586, 0.825057216, 26.9053429, 0.00451660347, -2.71556899, 113.226686, 4.39495588, 27.0218639, 0.0016021091, 2.36166231,\n        78.4112352, 9.6444584, 27.3729572, 0.000884200929, -1.90968005, 76.8773401, 0.363727556, 27.7587797, 0.00306695126, -2.87987575, 35.9356824, 0.902936439, 28.588167, 0.00268157302, 0.45674008,\n        54.4813545, 0.692618638, 28.5906113, 0.00287358386, 0.997979541, 100.1151, 4.48540798, 28.663683, 0.00256334527, 2.86568993, 92.418229, 1.96891351, 28.6830609, 0.0031269961, -1.01594008,\n        118.640952, 0.509555996, 29.0091665, 0.00278907209, -1.44449518, 43.0411024, 0.639853714, 29.0854341, 0.00278903716, -1.61872308, 58.2932854, 0.424478343, 29.1572252, 0.00247978282, 0.443925148,\n        101.001678, 0.249957327, 29.4669758, 0.00516283237, 3.11079329, 63.8358906, 0.381733147, 29.4853713, 0.00402523449, -1.78767609, 8.65302274, 1.2100712, 29.7036449, 0.00179905697, -1.62201334,\n        2.19969473, 1.40617375, 29.9417536, 0.00105621157, -0.805503772, 106.832542, 3.25507162, 30.5773613, 0.00181007185, -0.610813232, 86.1253221, 1.14380218, 30.6142639, 0.00263130604, 2.74186293,\n        112.214102, 0.837146623, 31.2141523, 0.0034815594, 0.252145985, 38.9035095, 0.214285714, 31.470346, 0.00983781099, -0.982765342, 90.5891352, 0.235760254, 31.6094891, 0.0181906186, 2.54678188,\n        81.9444663, 0.214285714, 31.7084525, 0.0240454894, 1.30385485, 87.0738856, 10.7960111, 31.9743888, 0.000891139794, 1.7509249, 64.6295387, 0.214285714, 32.7705666, 0.0315574637, -0.506757787,\n        104.485403, 22.9764477, 33.7030027, 0.000507160219, 1.67192728, 95.8093254, 11.0889517, 33.9248992, 0.0013443179, -2.82392751, 56.1377995, 0.236542621, 34.147668, 0.0443071827, -1.37011041,\n        2.15866252, 1.8718613, 34.4192333, 0.00171280082, -2.70037297, 37.6346904, 0.956747555, 34.6423191, 0.00218994395, -1.3182215, 108.601992, 1.10193762, 35.0151299, 0.00299535508, 1.37576215,\n        99.2912821, 0.304500415, 35.4395365, 0.00611634476, 2.56022903, 82.7420045, 7.34673899, 35.8875801, 0.000595603473, 0.0483323714, 56.6229436, 0.214285714, 36.0881295, 0.00954484382, -2.23037397,\n        59.7955446, 1.57949401, 36.2571492, 0.00138219398, 0.695472917, 95.7604269, 10.215098, 36.8291218, 0.000594825045, -1.10406043, 47.5827406, 0.227703499, 38.5762719, 0.0184571613, 1.5960603,\n        34.8114904, 6.59319222, 38.6852699, 0.000591027157, -2.38211588, 87.0762377, 22.6378562, 39.0169266, 0.000297360588, -1.59392709, 73.2533649, 0.214285714, 39.914728, 0.0176337788, -0.00820481925,\n        59.4837913, 0.254960545, 43.8883089, 0.00384744635, -1.90454446, 47.7671499, 0.824947967, 44.2586724, 0.00169089583, 1.60559397, 23.3857258, 0.64378095, 44.4049614, 0.00170809254, 2.83505304,\n        81.8096638, 0.214285714, 45.439045, 0.00458497711, 0.555167773, 56.0233595, 0.215795868, 50.1260228, 0.0212917899, 2.07389807, 47.5389718, 0.214285714, 50.408308, 0.00785065768, -1.74569854,\n        73.053466, 0.214285714, 50.6203325, 0.00549313332, 2.49221597, 64.7343702, 0.214285714, 52.6037096, 0.0114909195, 2.96484558, 55.3976636, 0.214285714, 56.2918986, 0.00419872323, -1.83070687\n    ],\n    // Articulation 9\n    #[\n        35.8454203, 51.7006803, 0.304154472, 0.0216290576, 1.66700364, 90.4176519, 2.58794061, 0.344008592, 0.0227133693, 0.904907768, 143.01108, 0.776914687, 0.365021192, 0.021668277, 2.48608999,\n        27.8851826, 0.274857726, 0.385657267, 0.219394803, 0.325310334, 97.9404486, 0.22022751, 0.639316033, 0.167617736, -1.53577763, 25.4282223, 2.0373464, 0.757197619, 0.0537022553, 2.00306969,\n        9.60327591, 3.98884749, 0.761588458, 0.0392749751, -1.70554776, 80.144793, 2.63927389, 0.87214154, 0.0531192951, 1.19048297, 69.9021069, 4.47890662, 0.899100762, 0.0439362257, -2.85499357,\n        127.918577, 5.69048185, 0.909721873, 0.0371034194, 2.57737947, 69.9284318, 51.7006803, 1.01142504, 0.0778564686, 0.765240511, 61.4455113, 0.684287622, 1.04932305, 0.134908346, 1.02690047,\n        156.945781, 6.4194018, 1.17847204, 0.0186046723, -2.23670565, 0.228388537, 51.7006803, 1.20408681, 0.044294929, 2.82702978, 134.525608, 2.02030842, 1.20574103, 0.0303946041, -0.740349466,\n        148.768433, 1.74600233, 1.28443753, 0.0336506575, -0.617105131, 32.2708816, 0.646645369, 1.41564099, 0.356575788, -1.01946512, 143.594685, 0.214285714, 1.4734683, 0.0647278967, -0.912149792,\n        124.407619, 0.471647139, 1.58926637, 0.179890127, 1.81948256, 5.33545876, 2.31059781, 1.82315677, 0.0392076146, 2.65648302, 31.3490114, 0.440493985, 1.83301917, 0.518255529, -2.96920799,\n        36.7789706, 0.463826745, 1.88997147, 0.295756606, 0.0215204214, 34.8108893, 38.2872112, 1.89708884, 0.0339608969, 2.80900039, 130.661738, 22.8356267, 1.95623395, 0.0414105264, 0.856643288,\n        69.6662332, 44.5768645, 2.00144084, 0.0516231563, 2.89799334, 35.0680182, 25.9990847, 2.13870872, 0.0563408703, -1.93988298, 156.339807, 1.16149764, 2.17524747, 0.0204985291, -2.68019571,\n        69.6766722, 51.7006803, 2.53630749, 0.0186794762, 1.53581998, 52.2626586, 0.306781025, 2.56156683, 0.0641277682, 3.05701249, 46.5282473, 0.762887423, 2.74381892, 0.0441420053, -1.42354182,\n        19.0893117, 0.719287195, 2.76740163, 0.113977166, -2.55189503, 102.522669, 0.776489957, 2.79642246, 0.0419330403, -0.435655164, 156.71208, 1.19655536, 2.8051708, 0.0215036021, 2.7338815,\n        93.4164926, 8.17785695, 2.83631646, 0.0145836792, -0.776804581, 104.594648, 10.5663601, 2.9967713, 0.0611759475, -2.25033912, 144.481189, 2.10420746, 2.99730345, 0.0711660643, -1.19080579,\n        106.836183, 1.36366802, 3.04575559, 0.0480881032, 1.92195531, 52.3177043, 17.1451025, 3.06548428, 0.140922757, 1.22484861, 130.44386, 11.8977168, 3.09681208, 0.0260156179, 2.10389472,\n        129.399602, 0.362137239, 3.25037621, 0.174848213, -2.35474118, 48.0944009, 4.17400367, 3.28915455, 0.0858071327, 2.03371216, 74.8269172, 1.10315634, 3.30617625, 0.0629728426, -1.83934424,\n        57.7994506, 0.581829857, 3.48916134, 0.0606904239, -2.67403798, 0.245124257, 0.372338602, 3.57488866, 0.0987655172, -0.70370179, 14.9291573, 1.40711141, 3.76710017, 0.0524972718, 1.15055203,\n        93.0618437, 0.214285714, 3.76900638, 0.141026083, -2.16404293, 6.86048904, 6.58068, 3.97657832, 0.0331125161, 1.43673385, 69.606197, 18.9825676, 4.03246298, 0.0660719781, 2.98338244,\n        137.415761, 0.697759857, 4.09560107, 0.107632279, 1.41617427, 161.749447, 0.80564133, 4.25706871, 0.0934873082, -0.376290595, 143.698161, 1.98930692, 4.49565696, 0.0700363781, 0.116171362,\n        64.2340765, 0.770541135, 4.57988521, 0.0826353813, -1.10379139, 121.129391, 0.442985608, 4.66615513, 0.136797504, -0.898199376, 69.7932969, 18.3518461, 4.78589741, 0.00854781283, -1.05132803,\n        153.709952, 0.578306017, 4.79878032, 0.177819655, -0.655120782, 34.8715745, 23.1577839, 4.87302109, 0.0162093212, 2.50397549, 69.6775461, 40.5897371, 5.04462749, 0.0276999812, -3.00202665,\n        139.531227, 0.616318556, 5.13093848, 0.02733112, -2.93527454, 47.9674176, 2.70063694, 5.34508868, 0.0345588843, 1.56014437, 87.1044679, 40.1449439, 5.43192754, 0.00418049365, 2.86840475,\n        151.076214, 0.824981075, 5.58907446, 0.0261325302, -3.07459532, 69.7300544, 28.9066293, 5.75840452, 0.0211934338, 1.34844315, 17.3705413, 16.3199195, 5.90432577, 0.0139851613, 2.56880844,\n        144.126995, 0.30384951, 5.97427573, 0.0566284506, 2.02815524, 110.279229, 0.611850503, 6.03125833, 0.0617118767, 0.0176281151, 121.882016, 29.5115701, 6.03149703, 0.0327807925, -2.12404315,\n        69.6094931, 27.2244245, 6.05917398, 0.0354929123, -2.02031153, 69.664096, 51.7006803, 6.33119212, 0.00859795632, 2.90402546, 72.8951994, 0.482959619, 6.53339883, 0.154024177, -0.8040186,\n        133.699056, 0.216155798, 6.58641262, 0.0336517398, -0.883931852, 0.0219875947, 34.1042548, 6.64622295, 0.0187258396, -2.64604658, 131.180564, 0.637737105, 6.65096792, 0.0738919802, -2.38247009,\n        161.933195, 0.595557142, 6.69510084, 0.10246318, 2.99127011, 151.348284, 3.23223299, 6.80620134, 0.0407161506, -1.19719939, 120.233174, 0.893615011, 6.95762022, 0.0590114834, -3.1016857,\n        106.951564, 3.27710765, 7.01764899, 0.0431494292, -0.898685168, 87.0511237, 23.3045866, 7.04782253, 0.055682279, -1.27862152, 47.8690783, 0.284595294, 7.10856608, 0.133926831, 2.92519882,\n        26.2058999, 9.9701689, 7.12493262, 0.00960812282, -2.88907589, 162.354704, 0.32668942, 7.26267895, 0.0518524871, -1.0540949, 113.514534, 0.524864675, 7.28348016, 0.0898275027, 0.270578691,\n        69.688283, 12.8217642, 7.56255736, 0.0103362809, 2.55163609, 0.00341907617, 25.2523757, 7.63839297, 0.00924315966, 0.0985106495, 136.123344, 0.694606866, 7.8172149, 0.0717353769, 2.75703029,\n        156.690488, 2.24693235, 7.87878603, 0.0183824638, 0.360077562, 69.6978804, 27.295694, 8.04900588, 0.0281393208, -0.74760757, 139.265218, 2.65069941, 8.10493771, 0.0203169566, -0.090288671,\n        69.704739, 51.7006803, 8.15618007, 0.00415443309, -1.85183348, 157.232968, 0.358223371, 8.17843939, 0.0329540849, -1.34492412, 124.053413, 0.306874023, 8.25272404, 0.0511171725, -2.70250382,\n        26.1760954, 3.41597981, 8.28254905, 0.0337747084, -2.80879068, 7.39305054, 0.957759803, 8.51348802, 0.0258050433, -0.914233856, 126.226016, 1.12593092, 8.52469942, 0.0379057641, -0.116175646,\n        15.5797894, 5.2029959, 8.56308691, 0.00257945418, 3.05924417, 87.1133202, 16.5998048, 8.56398934, 0.0102806006, 0.797315594, 82.256784, 0.360411656, 8.79946415, 0.0851786312, 1.61597129,\n        52.097925, 12.1247812, 8.79979093, 0.00543262592, 3.06746916, 104.498859, 21.2934328, 9.06115305, 0.0255846823, -0.956467744, 34.9225045, 24.1891235, 9.24089804, 0.00251918265, -1.39785927,\n        23.9814491, 1.22271193, 9.32882274, 0.0294447859, -1.02292378, 39.598548, 0.214285714, 9.46984908, 0.150899584, -0.724657014, 52.2681161, 31.847839, 9.50529182, 0.00880471751, -2.16592149,\n        34.876985, 16.6660923, 9.61909531, 0.00313442763, -1.93614312, 106.642414, 4.25125652, 9.94727091, 0.0228261463, -2.59789967, 31.4453078, 0.372950782, 9.9822231, 0.0591654101, 1.41732478,\n        104.530698, 51.7006803, 10.0239789, 0.0101917206, 2.59823861, 0.000690969975, 1.8395119, 10.1004909, 0.0215145435, 0.653097236, 132.377214, 0.777912918, 10.1249675, 0.0200218221, 2.11138805,\n        52.2459631, 24.6086583, 10.3145209, 0.00702041325, 2.63462818, 116.301431, 0.334599826, 10.4136871, 0.0440914516, 1.09777877, 87.0962626, 16.0413698, 10.5232784, 0.00370679616, 0.859435466,\n        87.0644526, 12.784293, 10.8379657, 0.00154649789, 2.56243806, 69.66594, 40.8359147, 11.0369287, 0.00800380715, 2.79118847, 90.5040514, 0.623833642, 11.0947911, 0.0474603413, 3.04539553,\n        113.135725, 8.72949877, 11.3856552, 0.00611151055, -2.92616168, 34.8509684, 6.24779809, 11.5023888, 0.0102414225, 0.0062683073, 56.3784229, 2.52282582, 11.5417596, 0.00357166488, -2.49281847,\n        80.5673705, 0.286621142, 11.6332579, 0.173920806, -0.909139481, 129.596139, 0.566225445, 11.7606936, 0.0105836658, 0.710255271, 17.4884405, 3.73032653, 11.7940368, 0.0109564057, -0.0984317816,\n        127.355125, 0.560538776, 11.9799346, 0.0273243752, -0.151599185, 16.0585666, 1.68158787, 11.9811886, 0.0251536244, 0.3401305, 113.199504, 20.109706, 12.0363222, 0.0196611213, -1.84362367,\n        87.1326019, 5.79750224, 12.2259253, 0.0184759902, -2.89142335, 34.8731972, 51.7006803, 12.4414058, 0.00322800452, -1.82445263, 69.5550194, 0.813771033, 12.9260025, 0.0143008933, -0.701383928,\n        34.8385588, 8.50778879, 12.9787495, 0.00196998168, 2.73877247, 113.231196, 6.36877023, 13.0154054, 0.012927388, -0.25414815, 104.537206, 12.740011, 13.2510466, 0.00625749478, 1.82869763,\n        5.56043593, 1.56258918, 13.2848897, 0.00842700874, 2.58220039, 104.494173, 42.5080518, 13.5105001, 0.000996428702, 2.12461161, 56.5262202, 2.28623378, 13.6808398, 0.0148084662, 0.224350378,\n        41.5343288, 5.07905531, 13.8321578, 0.00752029553, 1.47414517, 55.8619291, 0.214334876, 13.8496435, 0.139095594, 2.52373493, 24.2443505, 1.4539941, 13.8529602, 0.0130912486, -2.5056193,\n        137.149767, 3.01185408, 13.8990729, 0.00628497727, 1.92640197, 72.0538074, 0.214285714, 13.9318667, 0.128141551, 0.458138015, 78.7286002, 0.214285714, 13.9418653, 0.0144066608, -1.08837225,\n        104.484658, 22.638807, 14.0793207, 0.0127675515, -2.88308937, 17.4315412, 24.9733203, 14.1432206, 0.000943116807, 2.22725258, 69.6367259, 17.467326, 14.6895515, 0.0031875519, 1.57886953,\n        69.6601622, 51.7006803, 14.9044446, 0.0021695955, 0.287784032, 63.9169031, 0.233367643, 14.921099, 0.11038526, 1.16277829, 88.553637, 0.294229913, 15.0070461, 0.103738413, -1.639192,\n        104.51007, 20.0853865, 15.1040269, 0.0123499349, 2.6286158, 134.962764, 10.8713146, 15.1297719, 0.00686657905, -0.0148727952, 0.015590501, 12.9870371, 15.1392538, 0.00507031298, 2.38087858,\n        52.2722405, 51.7006803, 15.2551712, 0.00345094598, -1.59504192, 120.794813, 6.70106492, 15.6915759, 0.00424655171, 2.81154115, 87.0888558, 14.0812227, 16.0446854, 0.00504750174, -1.4842629,\n        17.4211793, 25.7593233, 16.050901, 0.00151554823, -3.05563238, 139.316143, 11.7150453, 16.077742, 0.00399371014, 0.165018666, 96.9529469, 0.302097293, 16.2634238, 0.0595651478, 0.48878323,\n        0.0412472557, 22.0738693, 16.5444258, 0.00125418775, 0.0520960614, 73.9590618, 7.11847594, 16.5914729, 0.00229489531, 1.93850322, 139.298767, 7.8585034, 16.8725376, 0.00451845289, 2.99738523,\n        17.4010279, 16.797613, 16.9463664, 0.00441930622, 0.884817588, 104.483172, 20.7515639, 17.2007804, 0.0056271952, -2.50514406, 126.253793, 5.06953298, 17.3219826, 0.00949809957, 2.24198646,\n        8.73071772, 12.3661932, 17.4738577, 0.000963682959, 2.41905969, 94.7242167, 1.27385427, 17.6538562, 0.0139750016, -2.87211124, 52.2057267, 9.99600336, 17.6901774, 0.0030883978, -2.33439534,\n        43.5333094, 0.287293074, 17.7517496, 0.0158164248, 0.379424377, 36.9800937, 0.598747231, 17.8044687, 0.0142284145, -2.16476826, 129.47978, 0.852362023, 17.8373995, 0.0225093694, -1.33860137,\n        69.6631366, 51.7006803, 18.064419, 0.00422217789, 2.68731726, 34.8586621, 14.5580026, 18.1110431, 0.00465216138, -1.55353835, 105.15673, 0.645216496, 18.158309, 0.0211406261, -3.0760388,\n        80.5463336, 1.53839167, 18.6719968, 0.0281397857, -1.35814688, 54.3770867, 0.563787595, 18.7132647, 0.0145661899, 1.95546926, 121.923413, 5.81050605, 18.7726019, 0.00274243462, -2.34969293,\n        69.6836846, 17.7340349, 18.8033752, 0.00450699046, 0.229448169, 101.217017, 1.08119047, 18.8091328, 0.0059390185, -2.38907041, 26.0996652, 51.7006803, 18.8149351, 0.00189626148, 2.8853272,\n        0.0216920958, 6.52930144, 18.9138788, 0.00799800863, -0.585719722, 95.7559371, 30.9974682, 19.1122316, 0.00259106778, -0.33202572, 119.67435, 0.27664417, 19.7252701, 0.0207710105, -2.96333798,\n        52.2695401, 22.5040912, 19.8772491, 0.000924296707, 1.35716003, 56.7965407, 0.475880305, 19.9807842, 0.0117659704, 1.91505546, 47.7304897, 0.240203615, 20.032803, 0.0884234609, -0.279529333,\n        95.7828414, 11.7697562, 20.0964787, 0.00381924956, 3.13196846, 44.3916175, 1.17716203, 20.2704704, 0.0065954831, 0.644113203, 34.7396644, 0.827624034, 20.7449493, 0.00447142432, 3.03086785,\n        17.3078561, 6.56007823, 20.8722423, 0.00117615057, 2.51043893, 104.476195, 7.11998163, 21.057157, 0.00336845882, -0.400133674, 113.228537, 5.08175831, 21.7350958, 0.00263699092, -2.32942582,\n        26.1156511, 9.16885011, 21.769264, 0.00131035203, -0.447248198, 62.5642915, 2.08304017, 21.9193574, 0.00378558781, 1.53556569, 2.20977704, 1.76152476, 21.9572998, 0.00220348174, 1.25579475,\n        85.0152849, 1.57025447, 22.0348367, 0.00731641692, 2.05662136, 104.479147, 27.809256, 22.5178804, 0.00081778898, 0.397202813, 50.1783735, 0.214285714, 22.9549333, 0.00792335276, -0.217144784,\n        104.504976, 10.7788147, 23.0276868, 0.00458118169, 0.533818765, 0.00120900302, 51.7006803, 23.0739551, 0.00104409737, 0.772220833, 67.5043269, 5.22312129, 23.0822094, 0.00256118859, 1.87462431,\n        113.204459, 10.3474393, 23.3035887, 0.00154185979, 0.636050598, 91.3594096, 4.34123383, 23.5333773, 0.00244513788, 0.36045772, 26.059327, 9.1058145, 23.7549399, 0.00105373092, 0.168534643,\n        126.308616, 1.63918426, 23.7706189, 0.00486547867, -2.10020003, 58.7302683, 0.457142857, 23.9136871, 0.00442189458, -0.725813675, 0.00432398279, 30.2833382, 24.0407774, 0.00088153477, -1.33722563,\n        104.481989, 50.3159305, 24.1782598, 0.000915435482, 2.97871643, 104.485767, 37.160939, 24.4414852, 0.000817423723, -2.46640273, 26.1388201, 7.8842228, 24.6025063, 0.00101501163, -2.41045211,\n        116.408117, 0.457142857, 24.8378588, 0.00633125174, -1.59521468, 104.489273, 24.7916124, 25.0408154, 0.00306087272, 1.00093684, 69.6685574, 26.9326127, 25.1106448, 0.00122852618, -0.165171883,\n        86.0850475, 0.565098826, 25.1506145, 0.00435021947, 0.148304588, 80.3224947, 0.217765981, 25.2824172, 0.0449236143, -1.29900645, 0.00189681114, 40.0966681, 25.3237214, 0.000654346313, -0.127376538,\n        39.6778049, 0.214285714, 25.4105351, 0.0171817032, 2.71894798, 91.2069904, 0.783529838, 25.8917869, 0.00310035613, -0.822274288, 30.4536474, 8.27210884, 26.3735407, 0.000607258268, 1.77848071,\n        97.6697032, 1.3342387, 26.5298733, 0.00258882093, 3.06516846, 41.9077804, 0.3548646, 26.5990535, 0.00530898919, 0.020971354, 8.69018462, 6.17713436, 26.7333314, 0.00069476345, 0.623041599,\n        88.3572266, 0.335044877, 26.9637947, 0.0215947388, 2.74041274, 28.3907724, 2.29404596, 27.422143, 0.00202816182, -0.515875544, 129.427546, 0.873599604, 27.4823656, 0.00750178668, 2.42593791,\n        112.331791, 0.777814099, 27.5120259, 0.0101475593, -0.0326534833, 39.1778928, 4.13605442, 27.7130349, 0.000916312805, 0.167408004, 104.370938, 1.06016582, 27.7867598, 0.00675441736, -1.06772483,\n        126.265834, 5.11284256, 28.0091587, 0.00318333616, -1.38251625, 70.4430071, 0.277128585, 28.0533759, 0.00808948794, -0.71799668, 55.8139489, 0.214285714, 28.1311765, 0.0740389168, -1.20429849,\n        95.7840326, 15.4746279, 28.395786, 0.00171978712, 2.95748339, 26.1529691, 9.44342995, 29.3095845, 0.000601293175, 1.22336572, 100.11787, 3.90132606, 29.3709208, 0.00170685019, 1.74022678,\n        81.5121946, 0.400138282, 29.5857923, 0.00580733726, -0.353531083, 73.8962587, 2.0394582, 29.6336954, 0.00187716987, -1.09274363, 46.8642083, 0.652645372, 29.9834297, 0.0041935595, -2.64309892,\n        63.9389311, 0.224390961, 30.1581116, 0.050919575, -0.148002552, 104.481054, 17.2484809, 30.2109584, 0.00218334527, 0.765395625, 71.9952847, 0.214285714, 30.6534347, 0.0477289881, -2.71899246,\n        84.73166, 0.861577379, 30.7516721, 0.00540122698, -1.50885327, 108.908464, 0.415035983, 31.3448378, 0.00610360013, -1.72298416, 0.00542011691, 41.5911455, 31.5145507, 0.000364260453, 1.3304241,\n        115.284213, 2.56822571, 31.6378635, 0.00254819918, 2.48153885, 104.664121, 0.887669787, 32.520431, 0.00432456756, -2.95288459, 48.8218595, 0.228856206, 32.6511389, 0.00559000258, 0.383974047,\n        89.2237501, 2.36483529, 32.6864034, 0.00278869405, 1.5963122, 96.8065066, 1.15045177, 33.3633825, 0.00665603663, -0.489434736, 55.1848997, 0.214285714, 33.5533267, 0.00716647811, -2.34701596,\n        126.260572, 7.68113725, 34.1426686, 0.00158561825, 2.50564942, 71.06629, 0.406078446, 34.5435477, 0.00525514324, 0.880140136, 104.489496, 51.7006803, 35.4352699, 0.000338401762, 0.350828817,\n        34.7982101, 3.86214859, 35.6961113, 0.000922789741, -0.955459579, 47.7052859, 0.214285714, 35.8681186, 0.0319194715, 2.26332481, 111.625295, 0.308969663, 35.9857486, 0.00474484704, -2.82638681,\n        95.8041373, 5.23911068, 36.7129694, 0.000905256198, 2.08360168, 88.2486004, 0.23028587, 36.9195947, 0.0101878489, -2.0985435, 121.901854, 0.689045996, 36.999494, 0.00418693439, -1.77885908,\n        125.364744, 0.234515717, 37.0698769, 0.0122619622, 2.67430699, 39.4048533, 0.489519575, 39.2938397, 0.00278734677, 1.44736665, 56.2163836, 0.234022533, 40.4955726, 0.00896883658, 1.77689061,\n        64.6115387, 0.516343385, 40.8410537, 0.00350729826, 2.28378456, 104.021378, 0.608468905, 41.1136717, 0.00226528259, 2.03240541, 80.1862138, 0.214285714, 41.2203356, 0.0164251864, 1.8329998,\n        71.76539, 0.787769561, 45.7603053, 0.0045035307, 1.40937928, 55.7986895, 0.214285714, 48.0608984, 0.0329950998, -2.33772173, 63.8948713, 0.214285714, 48.2202511, 0.0172681274, -2.35853607,\n        72.1661225, 0.214285714, 51.0065842, 0.00628772308, 0.283916258, 47.7412782, 0.218916966, 51.611421, 0.00927380509, 2.54226456, 0.00465541427, 0.214285714, 53.9135961, 0.00342352782, -1.52006179\n    ],\n    // Articulation 10\n    #[\n        75.5786221, 0.87275551, 0.61420204, 0.0544077898, 0.712467276, 69.4207781, 2.55707868, 0.61420204, 0.0267988775, -2.93536273, 60.4809737, 0.596287202, 0.61436989, 0.0591792513, 1.64728743,\n        145.49471, 1.74980813, 0.619676258, 0.0334778353, 1.31731559, 111.02038, 0.284209513, 0.64930612, 0.110892736, -0.976366662, 22.2105107, 0.33768353, 0.663942304, 0.0550910716, 0.652851074,\n        5.62176852, 0.267047667, 0.716671507, 0.0228012367, -2.42411331, 2.74183015, 0.248928544, 0.823479757, 0.0609407515, -1.31897439, 138.373644, 5.47487121, 0.944488839, 0.0304664624, 1.83239889,\n        71.7098137, 35.4615476, 1.04443808, 0.053790109, -0.226268518, 133.790771, 0.219501797, 1.17391226, 0.106848355, 1.00523821, 156.418351, 5.27672851, 1.19945859, 0.0624076964, -0.430219225,\n        118.333319, 13.8468472, 1.35570649, 0.0363458087, 2.42846506, 17.040531, 1.88770907, 1.40449606, 0.0295041093, 2.61470539, 68.5376883, 37.9221455, 2.07716233, 0.0164533497, 0.124717055,\n        129.373865, 5.21983855, 2.4806535, 0.0221101871, -2.26093407, 114.391839, 1.37362123, 2.89710356, 0.0300051625, 0.165998911, 0.599225378, 42.2267456, 2.94336018, 0.0152739013, 0.833062575,\n        39.1903029, 0.70707242, 2.97076544, 0.153395934, -0.334630267, 103.537363, 0.437107434, 3.21773045, 0.142610025, 2.49649313, 86.097095, 3.98147545, 4.21594101, 0.0188568015, -1.65682541,\n        97.8883735, 0.485639368, 4.47352394, 0.149330584, -1.09573135, 71.4479444, 0.251355415, 5.15527356, 0.0535540072, 1.61686292, 141.323048, 5.13049928, 5.30125224, 0.0157165751, 1.05092252,\n        107.782528, 1.07394542, 5.64720007, 0.048750752, -2.55223118, 34.7464257, 34.4587138, 5.94235711, 0.0224892587, 1.93564947, 69.8267469, 45.5354908, 6.90985842, 0.0157549927, 0.848190682,\n        49.2173393, 1.3789851, 7.07189021, 0.0313922216, 2.64670449, 149.690351, 0.218697688, 7.82540158, 0.0379886576, 0.117902101, 12.3664619, 1.32485092, 7.89032206, 0.0716805034, 0.80734169,\n        153.837323, 1.41932607, 8.18089823, 0.0243175791, -2.16878699, 149.61464, 0.246147256, 8.1830014, 0.0386816013, -0.336961914, 144.69689, 0.88721728, 8.43339469, 0.0529191146, 0.0147101408,\n        104.967725, 0.257123316, 8.60312955, 0.121218391, 0.566963965, 160.848021, 0.678881344, 8.61203412, 0.0213449269, 1.01500743, 128.416491, 1.41788405, 8.84854794, 0.0869449039, -2.31445775,\n        34.7921902, 29.8141189, 8.88927997, 0.0384199425, 1.29904212, 93.1902573, 0.352599413, 8.94074965, 0.124307398, 0.0163512682, 160.896021, 0.723800961, 9.19208732, 0.0222901031, -3.13339723,\n        128.427061, 0.52853274, 9.26328701, 0.100316022, 0.582184703, 33.9473654, 1.96175504, 9.40130211, 0.0531905459, 0.98016645, 160.912166, 0.750035511, 9.59874463, 0.0228268644, -0.398360886,\n        160.907093, 0.74994217, 9.60306423, 0.02292591, -0.564702529, 69.4345915, 37.7456501, 9.76450585, 0.0140651683, -0.151516193, 153.865746, 0.916046129, 10.0022738, 0.0210322422, -2.04394389,\n        26.5935054, 1.28242381, 10.1466704, 0.0162691523, 2.9404441, 141.419546, 1.37255248, 10.4139568, 0.017175004, -0.192191064, 34.6856766, 23.5088927, 10.5924414, 0.0187813744, 0.282696432,\n        159.387171, 1.30934335, 11.3519619, 0.0168565543, 2.18341155, 78.5679552, 0.965610137, 12.6035111, 0.043359234, 0.358264763, 43.3569551, 9.69554627, 12.666992, 0.00939312303, 1.94493384,\n        21.8812475, 8.45139079, 12.827511, 0.0130287199, 2.28268202, 54.5536043, 0.904895971, 12.8709493, 0.0668845276, 0.167748678, 154.037645, 0.980660727, 13.0545687, 0.0275368755, 1.01739844,\n        120.540847, 1.7887306, 13.3875982, 0.039898493, -3.06702906, 123.386592, 0.220365566, 13.6438919, 0.106891263, -0.666579608, 150.068812, 0.508817767, 14.0864932, 0.0277301197, 0.770061411,\n        88.1454486, 2.34342605, 14.2637041, 0.041756683, -2.87718715, 150.05974, 0.538585983, 14.6173381, 0.0271180986, 0.0996331896, 153.618762, 0.29667189, 14.7275014, 0.0202941941, 2.66737713,\n        158.621941, 0.825285275, 14.8238537, 0.0178837459, 1.05373863, 34.8416903, 33.1319264, 14.9363467, 0.0314546517, 1.69645767, 1.20060361, 0.346765741, 15.3184018, 0.0322772423, -2.08689311,\n        17.4974041, 43.1800861, 15.6926754, 0.00188434302, -1.83769297, 115.234976, 0.871207547, 16.1352876, 0.0639783879, -1.07204033, 95.7798789, 3.47617811, 16.8519942, 0.00757759803, 2.88696409,\n        102.081733, 1.02091441, 17.22189, 0.0418560713, 2.03921382, 69.7448301, 4.45844079, 17.5448259, 0.0298597335, 3.02010016, 149.941129, 1.34308188, 17.5534122, 0.0341640916, -0.395181021,\n        69.6511341, 45.0780696, 17.8616773, 0.0331808446, 1.20588555, 34.8054702, 29.1378592, 18.0314078, 0.0188689108, 2.59874049, 109.340401, 1.6987258, 18.4368151, 0.0315238018, 1.93880367,\n        140.494586, 2.40470548, 18.4940625, 0.0605771291, -2.80308628, 125.008042, 1.90693704, 18.8362457, 0.00665289431, 1.89810381, 157.13594, 0.214285714, 19.042429, 0.0347259888, -1.09638929,\n        30.1807605, 6.48048426, 19.7664975, 0.00763321867, 3.01588394, 0.0326455277, 5.06606974, 19.948437, 0.0237954878, -1.09400843, 136.366206, 0.376278693, 20.2806993, 0.0708418522, -2.26435037,\n        29.1718785, 0.237696611, 20.6183132, 0.0881067358, 1.12427198, 34.8382464, 51.7006803, 20.9198136, 0.0131102175, 2.16407786, 12.9854367, 2.31253727, 21.0170125, 0.0084541339, -2.89393417,\n        98.4491835, 0.442817967, 21.171554, 0.0568812858, 0.5688597, 159.145496, 2.87972409, 21.2976475, 0.012437652, -2.24083639, 68.7400785, 2.08002123, 21.3966259, 0.0255930057, -3.02626024,\n        158.845702, 3.43545789, 21.6715208, 0.0121143376, -2.67468438, 47.5480565, 1.79056309, 21.8770607, 0.0373398851, 0.769389956, 87.1823624, 23.276698, 22.1260839, 0.00310561196, 1.33803494,\n        39.2592828, 10.4295817, 22.180949, 0.00524939696, -1.95125845, 134.328686, 1.39406064, 22.632159, 0.0344175534, -1.89872075, 5.12446943e-06, 51.4641326, 23.3875397, 0.00994401829, -1.34617541,\n        130.66761, 17.0521349, 23.5170292, 0.0132487095, -2.72410785, 69.6810808, 24.5134415, 23.8736062, 0.0183719813, 0.0362874393, 51.2635229, 0.263383499, 23.9534037, 0.027741687, -2.46648227,\n        138.168397, 3.75316834, 24.153392, 0.0268253535, 2.74434613, 93.6026235, 8.04645794, 24.7873471, 0.013217435, -1.67149338, 52.143363, 9.82607192, 25.7186474, 0.0075810506, 2.15644476,\n        45.5140677, 0.214285714, 25.8508507, 0.0222734545, -2.65552487, 117.771389, 1.00264907, 26.0128868, 0.028990695, -2.0189037, 144.74198, 1.69121665, 26.6039397, 0.0317787979, 1.3818597,\n        15.0255704, 4.97727597, 26.6621838, 0.00609440614, 0.463790245, 69.6598922, 51.7006803, 26.7547194, 0.00394384571, 2.9974978, 111.952431, 2.28990288, 26.9571152, 0.0209265279, 2.13738297,\n        66.6146332, 0.481251445, 27.0579453, 0.0427521862, 2.11094084, 130.638353, 1.49323923, 27.2316544, 0.0390480186, -0.0791539795, 156.839388, 0.214285714, 27.4289413, 0.0349944882, -2.22832086,\n        69.648833, 46.3229548, 28.4579056, 0.00352107494, 2.39755218, 152.16723, 0.228571429, 28.7111981, 0.0363229336, -0.872287682, 74.2608516, 1.17665089, 29.2121546, 0.00943241435, -1.10091163,\n        139.366194, 0.925158705, 29.3503304, 0.0143456495, 0.466843723, 26.0669244, 8.05664011, 29.4290174, 0.00545782241, 2.48015926, 78.450061, 10.3989598, 29.6208925, 0.0220488469, 1.64313268,\n        34.8003419, 48.436784, 29.7466767, 0.0157505435, 2.23904111, 0.0185822828, 51.7006803, 30.6365261, 0.00069410819, 3.14208044, 87.0376198, 16.9250454, 31.4975119, 0.00719208742, -2.16570075,\n        104.186559, 0.588011871, 31.6701908, 0.0717149138, 1.33946381, 37.2862115, 0.440064941, 32.2253217, 0.0279219882, 0.567352584, 43.4567408, 32.0620058, 32.269809, 0.000729045723, 2.19105537,\n        17.3636099, 8.66862484, 32.3906762, 0.00531110478, -2.15140959, 121.895883, 16.7962661, 32.8551118, 0.00704612693, -0.413741494, 152.464012, 0.64989188, 33.1986896, 0.0343003911, -1.32132808,\n        52.1839434, 11.3231908, 33.3199211, 0.00541334421, 2.29699821, 104.551149, 15.282663, 33.9755228, 0.0064548744, 2.15313222, 63.1470746, 0.216985968, 33.997659, 0.0745333299, 1.62437778,\n        69.6703916, 46.5303703, 34.4356947, 0.00141251844, 0.431406461, 109.901056, 0.573305503, 34.5653253, 0.0353012614, 0.610017651, 107.721792, 1.58055125, 34.61368, 0.0278948507, 1.51389689,\n        17.3962065, 7.77282783, 35.2418825, 0.00256691011, -2.90642173, 121.904163, 15.134291, 35.2972481, 0.00704437175, -0.302309361, 34.8022154, 31.0230598, 35.5748522, 0.00715509767, -1.98297996,\n        143.694641, 1.23060497, 35.7700638, 0.00930171338, -1.0535302, 104.527553, 11.2164876, 37.7617695, 0.00630516944, -1.3868286, 0.0687864298, 19.0114771, 38.2335511, 0.00307884812, 2.89869544,\n        34.8323905, 51.7006803, 38.5879509, 0.0048224198, -2.71737712, 134.505608, 1.28906115, 39.0452008, 0.0107541901, -1.19078371, 5.3708719, 0.6876073, 39.2473329, 0.0237260854, -1.7239405,\n        69.6573195, 45.1618864, 39.5067915, 0.00373452883, -0.118275697, 34.8315976, 40.3995344, 40.4825763, 0.00237353869, -0.289054485, 69.612149, 8.99920104, 41.4325199, 0.00211880632, 1.37951674,\n        69.8057958, 11.9576032, 42.532403, 0.0030652356, 0.155401852, 26.0703436, 6.97030794, 42.6149438, 0.00230731549, 0.535023494, 128.63108, 0.214285714, 42.8466795, 0.0273985592, 0.204888325,\n        69.6497756, 19.9900042, 43.0593661, 0.00155580705, 2.38174667, 130.133445, 1.37761512, 43.2501874, 0.0198104508, -3.11113572, 69.6563925, 45.8656725, 43.9603617, 0.00110223305, 1.79354648,\n        95.919891, 4.86900662, 44.4372172, 0.00575628587, -0.0109018003, 34.8341446, 22.7304612, 44.6743049, 0.0055000226, -1.88073387, 121.920615, 6.5551173, 44.7504541, 0.00625174034, 2.62818084,\n        120.670548, 0.613143943, 45.0136963, 0.0132416278, -2.02813943, 69.6382914, 51.7006803, 46.4706728, 0.000669157289, 1.38470798, 21.7126364, 2.20533148, 46.9792927, 0.008689559, 0.651306536,\n        28.7725819, 0.677719343, 47.2617083, 0.026490835, 2.4158429, 104.380696, 1.23731609, 47.3678901, 0.0070218975, -0.548512879, 87.1013426, 10.9809539, 47.6001284, 0.00452448475, -2.67949954,\n        34.8204722, 22.8601086, 48.9727717, 0.00129763844, -1.55904063, 19.9256327, 0.566866174, 49.126904, 0.0439087938, -1.60790889, 54.4736637, 0.485989479, 49.5901619, 0.0206813752, -1.27684027,\n        0.0217775661, 6.72039406, 49.8553209, 0.00929990024, 0.67630584, 52.2687287, 13.8833126, 50.5335879, 0.00485299038, 2.94596431, 119.828611, 9.0622878, 50.8972859, 0.013243211, -1.63754983,\n        113.144615, 11.9425137, 51.0295144, 0.00828636097, -2.39885374, 126.30168, 1.97857459, 51.1390496, 0.0112154177, -0.750695633, 115.060423, 1.44642297, 51.1674, 0.00789819045, -0.267068452,\n        52.257427, 14.9701424, 51.8008243, 0.00181339909, -2.64837586, 88.7767371, 0.214285714, 52.0673272, 0.0381978047, 1.12630848, 78.1292055, 0.39782037, 52.4858646, 0.0137149444, 0.787385616,\n        2.65995773, 0.536554069, 52.5951521, 0.0146045091, 1.51774464, 87.0577312, 36.2301456, 53.170346, 0.000895854337, 2.54101662, 52.2201672, 51.7006803, 53.4693033, 0.00257459913, -0.655163219,\n        0.0176028085, 27.1988758, 54.3671222, 0.00205074757, 2.37555084, 91.3494619, 1.98205574, 55.2880647, 0.00508631157, -0.42503861, 69.6849418, 50.7110633, 55.5587446, 0.00080487141, -1.59845848,\n        108.645555, 8.27210884, 55.6100025, 0.000976534136, -2.36006996, 118.76301, 1.789775, 55.9788712, 0.003767197, 2.96785048, 40.8511285, 0.907168636, 56.0033409, 0.00822022612, 2.76401642,\n        104.507522, 29.0819526, 56.0594526, 0.00140355595, 2.62007794, 69.6646241, 51.7006803, 56.3932724, 0.00239768061, -1.78914624, 26.1266149, 40.6406563, 57.8711581, 0.00123046296, 0.39853375,\n        37.2252284, 0.214285714, 57.9294834, 0.0314594122, 1.69952759, 58.9015281, 0.80387539, 58.4304599, 0.00390309095, 2.07207524, 0.0288056858, 21.9594415, 59.0714011, 0.00426423572, 0.375900315,\n        137.206255, 0.418077949, 59.3549468, 0.0117149289, -0.316030688, 34.888504, 11.0829439, 62.1448237, 0.0037861894, 2.37203754, 87.0837009, 7.75931644, 62.5842379, 0.00394431662, 1.80094319,\n        106.636145, 2.9753344, 62.7099708, 0.00508960019, -2.30162121, 23.066938, 0.254571588, 62.9657754, 0.0107287415, 1.07907531, 13.970247, 2.31093938, 63.1003204, 0.00703774873, 2.04331169,\n        69.656764, 47.8338797, 63.4567949, 0.00130389407, -1.97992677, 87.0565572, 5.61777996, 65.269581, 0.00111861517, -2.22557099, 69.6673271, 51.7006803, 65.4316936, 0.00169297765, -1.376395,\n        113.189461, 4.76884388, 65.4697202, 0.00128575051, -2.39151167, 126.268905, 2.18678039, 65.8428798, 0.00488350742, 1.68448032, 11.4115372, 0.214285714, 65.9368061, 0.0121872549, -2.35506392,\n        69.650056, 22.3519698, 66.0423661, 0.00168001889, -2.73070047, 61.337855, 0.295105099, 66.2339594, 0.0158707907, 3.06359316, 8.54397016, 0.387851686, 66.307634, 0.0118219782, -0.556152244,\n        132.273926, 0.724630295, 66.360939, 0.00525683387, 2.14404957, 0.0221033654, 41.5866685, 68.3188098, 0.00161011354, 0.879070911, 73.9163893, 5.82946302, 68.9959481, 0.00100877937, 2.35201886,\n        94.7106136, 1.42006009, 69.5971088, 0.00837997894, -2.49408555, 56.5587877, 7.80856556, 70.2846119, 0.000961567082, -2.45651226, 126.317843, 0.89882834, 70.5406267, 0.00424858097, 3.025269,\n        43.4800545, 2.47041858, 70.9686632, 0.00497253172, -2.36005244, 91.4107169, 3.03979355, 71.3180868, 0.00537509644, -1.36850242, 104.485278, 23.4435723, 71.3357672, 0.00165197786, 1.60776288,\n        28.3353801, 2.06162995, 71.4351682, 0.0146980789, -2.77342698, 0.00985031989, 23.8263519, 71.9336702, 0.00223858058, -2.52155019, 20.4289318, 0.487359262, 73.5698115, 0.0378998349, -0.866351604,\n        17.3647118, 0.551881139, 73.7275829, 0.027444284, -2.48155117, 60.9740098, 3.61537825, 73.8894296, 0.00620936652, -1.28782102, 56.5524643, 2.74797013, 74.1143064, 0.00810917998, -1.62742197,\n        72.8036545, 0.448505062, 74.1355596, 0.00558736312, -2.29231753, 0.00976038526, 40.0697596, 74.7177932, 0.00135227965, -2.22774135, 113.211889, 4.63230996, 74.776143, 0.00111505254, -1.31310348,\n        82.7697304, 6.81721969, 76.0366128, 0.00144074443, -1.71065423, 26.0254133, 0.708284857, 76.4321088, 0.0111756817, -1.09332863, 94.4300477, 0.228571429, 77.5173605, 0.00473021308, 0.321503824,\n        87.063977, 14.5524155, 77.7212976, 0.000838951267, -2.06392131, 52.2416555, 25.6292068, 78.8279526, 0.000419400603, -2.00293963, 16.3005341, 0.862050556, 79.2436786, 0.0178474025, 1.57491239,\n        86.8859394, 0.439660691, 79.3659977, 0.00505932029, -1.85791111, 43.5567773, 8.62135629, 79.6828161, 0.00158474216, -0.367434892, 114.567132, 0.252968162, 80.3532876, 0.00975551239, 1.2444132,\n        104.471804, 4.54492857, 80.3609526, 0.000897322017, 1.78029157, 91.5154093, 2.51138296, 80.9500027, 0.00335445023, -1.20575555, 0.010890387, 9.77688406, 81.6913885, 0.00126916245, 0.922803043,\n        33.9197069, 0.214285714, 81.8901811, 0.00591119379, -1.43837882, 78.3997122, 4.27384366, 82.8006095, 0.000755067687, -0.205393081, 54.3887584, 2.11751363, 82.898982, 0.00138488163, 2.28121308,\n        29.3616177, 1.87087718, 82.9596755, 0.00274699938, -1.50879213, 0.000137042562, 0.214285714, 84.069675, 0.0142043952, 0.423744011, 39.2512013, 4.05598812, 86.0506624, 0.0010208135, -1.66362054,\n        67.4178064, 1.82033109, 87.7830693, 0.00148038558, -2.42678249, 117.5648, 3.26262772, 88.1458957, 0.00144507788, -1.6487697, 34.8519796, 14.7497789, 88.7573543, 0.000436719602, -1.59645408,\n        103.60581, 0.692764345, 89.543048, 0.00196414979, -1.98128694, 52.2636993, 31.0945721, 90.4268138, 0.000395238369, 1.19975687, 76.1924048, 2.58950979, 91.0593167, 0.0012364285, -2.1975032,\n        34.82919, 30.8101756, 92.0266794, 0.000463678378, 2.60382037, 63.1555341, 0.428552479, 92.8802459, 0.0092200592, 0.36823424, 26.1291996, 13.9213991, 93.5716874, 0.000615702974, -0.617989132,\n        98.9974585, 0.520505307, 93.7402314, 0.00336960722, -2.70081348, 109.007674, 2.20058348, 95.0272816, 0.00120518408, -2.33330935, 0.00286999563, 44.5873759, 95.0450195, 0.000578342558, -3.12029757,\n        41.2202339, 1.10768045, 95.8580909, 0.00136036191, -1.85790285, 2.5261569, 0.58295483, 96.8535912, 0.0026234043, 1.63329388, 34.8276802, 37.3961948, 97.4048096, 0.00035236702, -2.00699987,\n        19.5514491, 2.98679408, 97.5780076, 0.00224901283, -1.46573155, 52.246453, 39.4828472, 101.244228, 0.000251546309, 0.580719321, 27.5393541, 0.857274059, 102.647552, 0.00153139942, -0.702825464,\n        37.2761618, 0.214285714, 103.068295, 0.00457772034, -2.99016342, 0.0508501117, 36.1289001, 103.788244, 0.000764079834, -0.114950532, 87.0869601, 9.40344084, 103.916466, 0.000641741131, -0.679288329,\n        13.07992, 3.71984622, 104.881377, 0.00104764474, 0.113098631, 81.3166383, 0.214285714, 106.032251, 0.00354359283, 2.42383973, 15.6323623, 0.5899355, 106.677644, 0.00238152736, 1.87529338,\n        0.00995684464, 29.7353612, 106.90913, 0.000849683448, -0.892919185, 104.346907, 0.421735413, 109.014774, 0.0030758567, -0.158246603, 0.0144030935, 20.2689613, 109.991276, 0.000604781165, -2.02448836,\n        87.0583592, 10.0630135, 113.237283, 0.000441968604, -1.39127926, 87.0676567, 17.8873581, 116.36348, 0.0002885701, 2.25999561, 10.7965761, 2.39634075, 116.595727, 0.000707301477, -0.344318828,\n        88.8501608, 0.214285714, 119.734395, 0.00672909839, 1.23906525, 63.1610023, 0.214285714, 136.12484, 0.010211395, 2.80504717, 0.000560445391, 0.214285714, 161.889923, 0.00802445897, -0.830800315\n    ],\n    // Articulation 11\n    #[\n        130.432771, 0.576188586, 0.255898983, 0.0687785196, 2.72100107, 32.9210794, 30.5733816, 0.334662569, 0.0536525563, 0.458746632, 45.4555937, 2.89739731, 0.339414165, 0.102127258, -2.11115569,\n        19.1264603, 0.652464225, 0.475792383, 0.246870706, -0.255366307, 81.3878983, 13.4200012, 0.697041315, 0.00588324198, -2.58091243, 37.6752912, 1.28361836, 0.713865783, 0.105077739, 2.13004196,\n        107.960285, 0.342551317, 0.919232436, 0.0355993175, -1.81197748, 104.276837, 27.0898081, 1.03367502, 0.0274655171, -2.5137312, 102.562856, 0.399246771, 1.04141801, 0.0538820573, 0.232163083,\n        87.9995029, 0.704372172, 1.0476957, 0.0279039194, 1.11806284, 24.0648034, 2.73660236, 1.09684464, 0.0558607134, -1.71219868, 59.5141977, 0.740466076, 1.14496822, 0.1162108, 0.545544038,\n        16.0074213, 0.447285292, 1.62919458, 0.125775502, 1.98008909, 119.741194, 0.595917958, 1.70522829, 0.114181962, -1.34563137, 128.449431, 0.808089225, 1.71003038, 0.127795459, 0.0912509047,\n        27.3009616, 0.629201318, 1.83084889, 0.305467497, 0.953838479, 147.980722, 9.74575459, 1.90366241, 0.020813461, -2.62931783, 69.6789327, 30.4521708, 1.9945308, 0.0578260477, 0.702505364,\n        66.3557189, 0.405392031, 2.22819285, 0.167357884, -0.754198046, 134.685472, 0.447781033, 2.28338927, 0.103086111, -1.77611827, 56.2745697, 0.730680716, 2.44966376, 0.054551993, -1.3320488,\n        156.511098, 0.21931241, 2.55858413, 0.0449586036, -1.49469624, 69.7266092, 38.0251952, 2.67091286, 0.0110916739, -2.72258558, 121.649451, 1.46590201, 2.7198751, 0.0331587664, -1.46561426,\n        30.3424155, 0.381609201, 2.79982747, 0.144555224, 0.748699202, 12.9970149, 11.2479239, 2.85139278, 0.0516651734, 2.90719979, 137.073798, 0.791303417, 2.92496919, 0.166107134, 0.065232878,\n        104.291329, 35.3941823, 2.94575821, 0.0262399951, -2.17610271, 156.580195, 25.5918612, 2.97088131, 0.0154599641, 3.0736561, 156.67474, 10.6023165, 2.97687078, 0.0220362134, 2.07200682,\n        69.6708063, 28.2997323, 3.00498685, 0.0711223293, -1.80000334, 156.841989, 12.3857155, 3.02028963, 0.0203077674, 2.9258217, 13.0803442, 0.375475356, 3.2426479, 0.0440823155, 1.28559778,\n        99.9272502, 0.283232234, 3.53863012, 0.102177417, 3.05409951, 69.7358563, 37.0089239, 3.58055187, 0.0242558765, 0.763246472, 4.55062051, 0.24455779, 3.61819678, 0.154637042, 2.82151187,\n        58.7135529, 0.25321338, 3.65939281, 0.244340193, -2.69884004, 73.6974963, 0.219233605, 3.69173624, 0.0812370241, -0.937890917, 43.9915386, 0.367578543, 3.80607511, 0.208098829, -2.87758918,\n        69.4586095, 50.4432069, 3.8938241, 0.00841618336, 2.87396808, 147.929353, 42.0759789, 3.91520284, 0.0111610455, -2.11883537, 103.911387, 0.443061093, 3.92010769, 0.0477594811, 2.77475273,\n        125.455777, 0.216045015, 3.95851613, 0.110417817, -1.0458654, 31.8346023, 0.298491883, 3.96116082, 0.110669489, -0.279924094, 9.69117832, 0.279881079, 3.99628384, 0.101131211, -0.458271561,\n        104.422351, 51.5765391, 4.01087684, 0.019242846, -2.30759798, 93.9087899, 1.58775794, 4.07325245, 0.0458253925, -0.515214078, 92.0258078, 0.732664935, 4.26941128, 0.0905087454, 1.87739321,\n        33.295062, 0.386478179, 4.32244301, 0.20607905, 0.403345529, 11.010827, 0.273579196, 4.52288605, 0.152215981, 1.00793985, 146.124969, 1.66095282, 4.545847, 0.0171528318, -1.60775488,\n        41.5023801, 0.390736475, 4.61706161, 0.155798912, 2.10927012, 155.532312, 1.14187423, 4.62490114, 0.0366459099, -2.28494954, 116.551449, 0.850189159, 4.81005375, 0.0243959393, 2.31061573,\n        61.0417263, 0.317614882, 4.83150998, 0.171215617, -1.92211932, 69.6723527, 29.6897293, 5.00338909, 0.0319391157, -1.40189926, 85.3774315, 1.01248364, 5.01557848, 0.0982229648, 1.770065,\n        131.590287, 2.48216379, 5.05383119, 0.0179223886, 1.49866373, 0.0359541346, 15.1970032, 5.17324611, 0.0247579267, 0.407787261, 141.860971, 0.50324227, 5.23852781, 0.0592077773, 2.34091565,\n        87.2319152, 9.03931424, 5.30157624, 0.01215608, -0.18520512, 150.723082, 0.756523106, 5.33026172, 0.0295851481, -1.40916998, 162.904114, 0.214285714, 5.43168868, 0.0582378114, -0.91519685,\n        69.720088, 47.5744143, 5.66530316, 0.0117968612, 2.17194412, 47.0425623, 6.49942502, 5.93299581, 0.0222134245, 0.961348973, 0.0393692256, 15.4610865, 5.97478517, 0.03948175, -1.94531526,\n        87.1559827, 19.2551352, 5.98566073, 0.0316680661, 1.7774396, 158.944398, 0.74862635, 6.05433246, 0.0640240926, 0.194727002, 158.944436, 0.749611185, 6.06138789, 0.0642681079, -0.626038216,\n        155.830288, 0.517006803, 6.30457179, 0.0432592481, 0.748519222, 95.735633, 25.2037295, 6.31729295, 0.00687191682, -1.80799106, 150.799623, 2.08518742, 6.40532179, 0.0293526449, -1.0718943,\n        81.2606254, 0.372019257, 6.42185419, 0.12893687, -2.13232969, 123.86501, 0.214500023, 6.45605405, 0.0525868297, -1.57607453, 35.5974865, 0.392905941, 6.56546446, 0.0816207217, -1.11448287,\n        112.727661, 0.214285714, 6.75217249, 0.0704968665, 2.84820931, 139.435274, 47.7480086, 6.76732856, 0.00316764662, 2.97119212, 80.2189568, 0.257777864, 6.81267187, 0.156631812, 2.36691111,\n        97.5488422, 0.667633792, 6.81725273, 0.0239671959, -0.715662139, 138.545286, 0.214285714, 6.85005102, 0.167022711, -1.39931639, 121.853072, 19.3012337, 6.97431171, 0.0268162849, -1.55324516,\n        144.077917, 0.407660114, 6.98073139, 0.0321648816, 0.784365417, 69.6812551, 45.1717201, 7.00530009, 0.0258950917, 1.00176908, 104.545487, 51.7006803, 7.15799118, 0.00765928865, -0.175200097,\n        107.30392, 0.408567636, 7.36250707, 0.0610418132, 2.96182249, 128.452239, 3.71768115, 7.58342104, 0.00947826163, 1.63002443, 29.0640255, 0.214285714, 7.9791467, 0.0475079255, -0.711557094,\n        104.506235, 41.2985655, 7.99370848, 0.03078624, 1.84974584, 61.034309, 13.9042875, 8.02206904, 0.0359720565, -2.51036647, 52.4874789, 0.371998828, 8.29664932, 0.104086292, 2.30898448,\n        34.795275, 13.5297211, 8.40659767, 0.0182766054, -2.33398954, 156.129843, 0.517006803, 8.43345973, 0.044373891, 1.68850788, 162.583788, 0.547061923, 8.61326609, 0.0518931286, -0.479364419,\n        0.0639786198, 19.2234975, 8.82297878, 0.0258875737, 1.28846302, 87.1355033, 23.5236544, 8.93718429, 0.0141624221, 0.984545939, 62.8452817, 0.375767012, 8.9542594, 0.0649710455, 0.719207796,\n        69.6410349, 14.6923791, 8.98931764, 0.0293545687, 1.26787187, 150.760296, 0.613408889, 9.17175588, 0.0291042024, 2.3619719, 132.764205, 5.58963859, 9.19817215, 0.0125609074, 2.08038841,\n        113.225942, 7.17488346, 9.34978544, 0.00708436742, -2.92597009, 22.0799908, 1.15540747, 9.39644981, 0.0434949938, 1.60331478, 150.620567, 0.392495893, 9.45337487, 0.0212821651, -2.33561839,\n        132.818264, 7.19129916, 9.86951936, 0.0131672148, -0.734082377, 141.68705, 0.215483759, 9.95786377, 0.0481506297, -1.60191473, 69.6245865, 42.0110614, 9.97681695, 0.0168509313, 1.16200808,\n        58.7365776, 4.92579413, 10.1088632, 0.0402905797, -0.765375699, 69.6551095, 24.4175219, 10.1458332, 0.0116586334, 0.0145947377, 0.0022176137, 49.5935389, 10.2801413, 0.00613981017, 1.9850926,\n        34.8298753, 30.0808681, 10.5885751, 0.00523580676, -1.12351846, 91.38695, 6.25016267, 10.7145356, 0.00660580885, -2.78312875, 70.7362222, 1.12313907, 10.8829086, 0.0575477468, 1.49533262,\n        69.6500422, 51.7006803, 11.0529983, 0.0135621432, 1.97811136, 29.3509659, 0.489160607, 11.0697603, 0.0797119264, -0.0975416614, 34.7894713, 16.0271906, 11.1557809, 0.00950878798, 2.45536726,\n        33.6158329, 0.538712371, 11.3300345, 0.0367107095, 2.73424172, 150.402667, 0.231961043, 11.5413294, 0.022400232, 1.4010341, 34.8835144, 48.3773442, 11.5433138, 0.00254453799, 0.474809295,\n        104.503509, 38.6225676, 12.0295976, 0.0125259207, 2.14881586, 55.0984505, 0.615806417, 12.1941987, 0.0191135948, -2.75263246, 25.7089575, 0.342508778, 12.2230492, 0.0157478185, 2.7450481,\n        98.0435853, 4.51249713, 12.3188277, 0.00417551094, 2.49369453, 120.959017, 0.776061109, 12.3740406, 0.0268633988, 3.02073383, 15.1407846, 3.20988703, 12.4234537, 0.0090343783, 2.08307915,\n        39.1520202, 2.76349511, 12.5804976, 0.00415426148, 3.00959919, 3.18679375, 0.214285714, 12.6949698, 0.0406375647, 0.727446453, 125.995355, 0.214285714, 13.136629, 0.0569079863, 2.09052676,\n        85.012619, 3.52848852, 13.1869516, 0.0169593683, 3.12209211, 134.876566, 0.538111525, 13.2140538, 0.0361076864, 0.200910026, 109.902441, 1.95827214, 13.218343, 0.00931761267, -1.67405967,\n        46.9018888, 1.22013833, 13.3231909, 0.019767692, -2.47162187, 128.390554, 1.66267521, 13.4361219, 0.012171276, 1.53058432, 67.3654968, 0.231877158, 13.5420301, 0.054030856, -2.16596008,\n        0.0036517594, 23.6250948, 13.5580834, 0.00371273587, 0.602697096, 70.2387784, 0.214285714, 13.5718303, 0.0365963598, -1.3259285, 77.5508943, 0.806759868, 13.7313091, 0.014565544, -0.550214055,\n        69.6631578, 49.993919, 14.0286121, 0.0116783775, 2.18303316, 69.6603875, 45.0990806, 14.1646438, 0.0022208074, 2.60593802, 87.3444235, 0.782962291, 14.2538184, 0.014768011, 1.65271235,\n        136.612026, 1.93876281, 14.2641107, 0.0106522829, -1.0141134, 133.224984, 0.747929057, 14.2938136, 0.0142888129, -1.20937861, 113.836572, 1.36158223, 14.7396962, 0.00820674612, 1.38345925,\n        143.906165, 0.404335594, 14.8070201, 0.0284987361, 1.68410894, 104.556149, 5.55691869, 14.8905232, 0.00252952905, -2.46705699, 0.0410168929, 17.3634053, 14.9264318, 0.00452847095, 0.0885572453,\n        69.6686697, 20.4534131, 15.0339657, 0.00952494714, 1.19551812, 22.4052947, 0.264684486, 15.2754374, 0.0270990949, -2.92720518, 0.000931029599, 19.0915882, 15.4407077, 0.00210899904, -1.96399093,\n        11.6241974, 0.585463454, 15.5776841, 0.0154257745, -0.942772198, 87.0768588, 19.5060466, 15.7455634, 0.0040210304, -2.34553906, 52.2584498, 19.9149517, 15.9782307, 0.00853442306, 2.9141094,\n        104.466571, 8.56075881, 16.2324908, 0.00314528547, 2.96628759, 34.8478745, 13.9527911, 16.3177189, 0.00312097641, 2.8183109, 0.00119195021, 32.6718595, 16.4662022, 0.00211260382, 1.08587185,\n        0.017187773, 51.7006803, 16.8736398, 0.0060556707, 0.105713033, 87.0937107, 20.5828866, 16.9989196, 0.0119291698, 1.09705518, 130.62856, 10.1435351, 17.0881852, 0.0137864849, 1.06134717,\n        139.840781, 0.944319736, 17.4551269, 0.01471517, -0.368756955, 8.71231663, 7.44882422, 17.6195858, 0.00598147731, -1.98371966, 69.6419917, 18.7528515, 17.7853114, 0.00282204477, -1.46799216,\n        76.0349707, 0.280360928, 17.8157155, 0.0263940513, 2.47271607, 118.491089, 1.12845362, 17.829497, 0.0200898627, 2.46536067, 104.476321, 11.7735749, 17.8304833, 0.00451646143, -1.40877984,\n        104.487974, 38.254107, 18.0451177, 0.00938218193, -2.92089197, 69.6623296, 18.2811712, 18.0777391, 0.00714943923, -2.11837748, 130.630987, 5.00950567, 18.1752002, 0.0059075221, 2.28640857,\n        43.5441592, 12.1003979, 18.7809626, 0.00264540195, -0.159705414, 17.4810626, 0.484729047, 18.938314, 0.00569007294, 1.42030634, 34.8059903, 1.25211913, 18.9976375, 0.00737630606, 3.08311821,\n        34.8357663, 42.6514301, 19.0179446, 0.00320311312, -1.76028652, 74.0310746, 6.62246022, 19.0724176, 0.00505682019, -3.11573236, 41.7946981, 0.313511989, 19.4100999, 0.0236006658, 1.90768277,\n        93.5324758, 1.57091875, 19.5045094, 0.00684695367, 2.32150553, 26.9340571, 0.214285714, 19.6690109, 0.0200995284, 1.83196953, 100.216159, 3.77098489, 19.867273, 0.00312863629, -1.24114658,\n        69.6622603, 51.7006803, 20.0127157, 0.00498730347, -1.78468598, 89.9499455, 0.624234836, 20.178656, 0.0167332755, -1.15735894, 65.3946643, 1.42238525, 20.2600997, 0.00502824332, -2.30957937,\n        49.781797, 0.544878573, 20.4016988, 0.00944392598, -0.742715924, 100.063052, 8.37287752, 20.4128844, 0.00355482608, -0.976770252, 5.57515425, 0.214285714, 20.423351, 0.0157694887, -0.142885357,\n        43.5999919, 12.2674601, 20.7807997, 0.00128088476, 1.57027215, 8.62698775, 1.15073051, 20.9046278, 0.0070876186, -0.343651642, 87.0866584, 24.1998535, 21.0396422, 0.00386006785, 2.71981075,\n        139.312692, 16.5442177, 21.2831181, 0.00226953375, -2.52821497, 124.035573, 1.13597116, 21.5921231, 0.00712902334, 0.854723509, 97.9611031, 3.65526404, 21.9485648, 0.00455357861, -3.1005566,\n        69.1218177, 0.214285714, 21.9620221, 0.00749271161, -1.51945558, 69.6639605, 21.3207509, 22.0038167, 0.0026416172, -2.15344462, 19.8066346, 0.363927312, 22.0287698, 0.00910946134, 2.31555672,\n        105.406563, 0.462045151, 22.0547118, 0.0143918966, 1.65299318, 113.196602, 14.8315233, 22.1571472, 0.00354532812, -1.8584049, 87.0760447, 51.7006803, 23.0266187, 0.0016993532, 1.03807675,\n        46.7919512, 2.3931896, 23.2683057, 0.0039576992, 2.3817413, 34.8419033, 15.5622249, 23.4026887, 0.000856411115, 2.55796638, 87.1182126, 0.290799201, 23.4051529, 0.0103052232, -0.713329095,\n        117.521973, 5.94603679, 23.4654679, 0.00299632322, -2.04436929, 0.00891475942, 51.7006803, 23.9121756, 0.00105529061, 1.15317971, 121.906575, 1.84152854, 23.9462999, 0.00694462026, 3.12455875,\n        104.493093, 12.0847214, 24.039714, 0.00392176316, 0.601019469, 82.6662745, 1.41701952, 24.2551252, 0.00513485713, 0.739600889, 52.2585964, 14.0272472, 24.3611263, 0.00302409779, -1.12764669,\n        40.3920201, 0.247206775, 24.4460759, 0.00910281901, 0.843448367, 52.4615715, 0.520906062, 24.4766287, 0.0205907864, 3.01268929, 43.6104892, 0.214285714, 24.6590008, 0.0220088899, -0.952115798,\n        87.0724091, 13.358281, 24.93362, 0.00379221729, -0.360693171, 8.72561556, 6.08908604, 25.0324901, 0.00174907911, -1.94705532, 93.5013083, 1.19895123, 25.1165244, 0.00785544238, -2.97125584,\n        34.822504, 51.7006803, 25.6776713, 0.000919543046, -0.184405389, 0.015472733, 51.2113528, 25.9891124, 0.000680758525, -0.564885563, 61.2079364, 0.329175867, 26.1754316, 0.0188454273, -0.140484429,\n        49.0058214, 0.713326954, 26.3126562, 0.00347018573, 1.9930605, 34.8365721, 46.1807437, 26.3316172, 0.000489260906, -1.24135972, 58.7959651, 1.43987311, 26.3465915, 0.0034664187, -0.607929612,\n        87.0742531, 21.607114, 27.0409622, 0.00180813997, -0.88680421, 78.3738792, 4.35273373, 27.0800023, 0.00204988781, 0.636434449, 104.507089, 9.60455722, 27.5555268, 0.000889972668, 2.13715251,\n        56.694975, 0.616334948, 27.5891087, 0.00478770388, -0.314699211, 113.199073, 16.8455699, 28.0761078, 0.00127114237, 1.46550177, 33.8221416, 0.874373964, 28.091562, 0.00408608607, 0.974492872,\n        23.7879884, 1.27075322, 28.311539, 0.00140853121, 0.207854657, 13.0805239, 1.16265876, 28.9221065, 0.00220817898, -1.65178363, 113.183291, 9.91774454, 28.9402576, 0.0019330718, 1.28635238,\n        104.510174, 22.8052236, 28.9810609, 0.00199481724, 2.05736247, 109.739025, 0.416859416, 29.7256452, 0.00726900038, 0.14290225, 87.0711569, 27.8945761, 30.0272416, 0.0010907545, 3.12813068,\n        8.67842623, 1.29076308, 30.1578839, 0.00285499587, 2.03142523, 30.529302, 0.486160606, 30.3963024, 0.00260830628, -2.12001371, 104.410198, 2.29225803, 30.753846, 0.00187248595, 3.02513615,\n        87.0780823, 3.51567794, 30.8985936, 0.00210964777, -2.40581544, 94.5734296, 3.11818073, 31.9250447, 0.00225867922, 3.13839507, 3.06113568, 0.342414128, 31.9459417, 0.00591591961, -2.68988487,\n        0.00325025817, 5.76650537, 32.1946725, 0.00170832977, 0.0774135611, 117.553084, 5.48928007, 32.4205552, 0.00107497897, 2.46134275, 104.493915, 9.59983055, 33.0268319, 0.00149579513, 1.70122432,\n        52.59157, 0.242528895, 33.5031481, 0.0241722026, 2.58278686, 121.201051, 0.318335279, 33.6938061, 0.00728914611, 0.476792076, 52.2342034, 14.0655549, 33.8700192, 0.000775718792, -2.1519505,\n        95.7773209, 13.0969132, 33.9358252, 0.00116138056, 2.82249164, 78.4258188, 0.244395876, 34.1066104, 0.0134171867, 2.3522449, 69.8029598, 0.214285714, 34.8469107, 0.0166320377, -2.59611443,\n        69.6630799, 37.8958925, 34.9198248, 0.000457319002, 1.90356653, 17.4129325, 20.5748968, 35.5333128, 0.000463624489, 2.36682754, 81.5784419, 0.451124815, 36.543647, 0.0025156491, -2.07319758,\n        72.9796425, 0.225014464, 36.7775131, 0.004723285, -0.559573768, 104.50064, 13.8388679, 36.9650684, 0.00109723394, -1.62141409, 43.8972413, 0.359926286, 36.9915383, 0.0068387047, -0.479922253,\n        61.1100812, 0.214285714, 37.1024039, 0.0235083529, 2.47638231, 63.1216137, 1.63428771, 37.3241814, 0.00182559577, -2.53992354, 73.7315673, 0.214285714, 37.8695893, 0.0039943871, 0.613752551,\n        91.412139, 1.21330683, 38.4659868, 0.00204294891, 0.257367289, 17.4176692, 22.1193778, 38.5710395, 0.000413225504, 2.45217346, 86.8259646, 0.214285714, 40.7831365, 0.0081178795, -0.916900599,\n        104.487996, 20.4070212, 41.9313271, 0.000484744117, -1.44794298, 26.1285885, 10.2308901, 42.1780074, 0.000525669288, -1.82565986, 95.3538552, 0.214285714, 42.6605411, 0.00768385539, 1.61186731,\n        95.7550174, 3.54753536, 43.207182, 0.000985897454, -2.93296061, 103.903601, 0.214285714, 44.5414956, 0.00480576141, -0.58833375, 113.155583, 1.10168433, 44.9768388, 0.00162173012, -1.48137228,\n        78.3659911, 0.232435337, 46.7791429, 0.00730194806, 0.659890416, 52.53793, 0.214285714, 47.5392509, 0.00895828075, -1.60681893, 69.7723808, 0.214285714, 50.8741335, 0.00945292223, -1.61757576,\n        61.4997863, 0.290977262, 53.872485, 0.0021909053, -1.78115722, 0, 0.214285714, 56.7818622, 0.00539152512, -1.52389305, 60.9780231, 0.214285714, 56.7818622, 0.00829158634, -2.31660736\n    ]\n];\n\nFile.readAllString(folder +/+ \"notes.tsv\").split($\\n).do { |line|\n    if(line.size > 0, { addNote.(line.split($\\t)) });\n};\n\nevents.add([duration, [0]]);\nscore = Score.new(events.asArray);\nif(compile, {\n    score.write(folder +/+ \"performance.osc\");\n    0.exit;\n}, {\n    score.recordNRT(oscFilePath: folder +/+ \"stereo.osc\",\n        outputFilePath: folder +/+ \"Whiplash.wav\", sampleRate: 44100,\n        headerFormat: \"WAV\", sampleFormat: \"float\",\n        options: ServerOptions.new.memSize_(131072).numWireBufs_(512)\n            .numOutputBusChannels_(2).numInputBusChannels_(0),\n        action: { |status|\n            if(status == 0, { \"Rendered Whiplash.wav\".postln }, { \"Render failed\".warn });\n            if(options.includesEqual(\"render\"), { status.exit });\n        });\n});\n)\n";
const sourceLines = engineSource.split('\n');
const definitions = new Map();
for (let start = 0; start < sourceLines.length; start++) {
  const line = sourceLines[start];
  const synth = /^SynthDef\(\s*\\(\w+)\s*,/.exec(line);
  const helper = /^(\w+)\s*=\s*\{/.exec(line);
  if (!synth && !helper) continue;
  const name = (synth || helper)[1];
  const terminator = synth ? /^\}\)(?:[,;]|\.add;)?\s*$/ : /\};\s*$/;
  let end = start;
  while (end < sourceLines.length) {
    if ((end === start || !/^\s/.test(sourceLines[end])) && terminator.test(sourceLines[end])) break;
    end++;
  }
  if (end === sourceLines.length) throw Error('Incomplete source for ' + name);
  definitions.set(name, { start: start + 1, lines: sourceLines.slice(start, end + 1), helper: !!helper });
  start = end;
}

// Follow calls in the actual patch, including any shared helpers they call.
function helperNames(name) {
  const used = new Set();
  function visit(patch) {
    for (const line of definitions.get(patch).lines) {
      for (const [, fn] of line.split('//')[0].matchAll(/\b(\w+)\s*\.\s*(?:value\s*)?\(/g)) {
        if (!definitions.get(fn)?.helper || used.has(fn)) continue;
        used.add(fn);
        visit(fn);
      }
    }
  }
  visit(name);
  return used;
}

// Keep SuperCollider text literal. Tokens only change its color.
function syntax(node, text) {
  const token =
    /\/\/.*|\\\w+|"(?:\\.|[^"\\])*"|\b(?:arg|var|this|true|false|nil|inf|if|switch|while)\b|\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b|\b[A-Z]\w*|\.(?:ar|kr|ir|new|add)\b/g;
  let offset = 0;
  for (const match of text.matchAll(token)) {
    const word = match[0],
      span = document.createElement('span');
    span.className = word.startsWith('//')
      ? 'jsComment'
      : /^\d/.test(word)
        ? 'jsNum'
        : /^[A-Z.]/.test(word)
          ? 'jsCall'
          : /^[\\"]/.test(word)
            ? 'jsVar'
            : 'jsKey';
    span.textContent = word;
    node.append(text.slice(offset, match.index), span);
    offset = match.index + word.length;
  }
  node.append(text.slice(offset));
}

// Number and color only the listings the listener opens.
function sourceBlock(container, name) {
  const source = definitions.get(name);
  if (!source) throw Error('Missing SuperCollider source for ' + name);
  const { start, lines } = source;
  const block = document.createElement('pre');
  block.dataset.function = name;
  block.textContent = lines.join('\n');
  container.append(block);
  function expand() {
    if (block.childElementCount) return;
    const fragment = document.createDocumentFragment();
    lines.forEach((text, i) => {
      const line = document.createElement('span'),
        num = document.createElement('span'),
        body = document.createElement('code');
      line.className = i ? 'jsLine' : 'jsLine definition';
      num.className = 'lineNo';
      num.textContent = start + i;
      num.setAttribute('aria-hidden', 'true');
      syntax(body, text);
      line.append(num, body);
      fragment.append(line);
    });
    block.replaceChildren(fragment);
  }
  return { start, lines, block, expand };
}

// An auxiliary SynthDef can end earlier or later than the main note.
const auxiliaryPatches = {
  brass: {
    name: 'brassLip',
    role: 'Attack',
    duration: (event) => (event.strike > 0 ? Math.min(0.144, event.closeAt ?? Infinity) : 0),
  },
  horn: {
    name: 'hornRoom',
    role: 'Room',
    duration: (event) => event.roomTime ?? 0,
  },
  hat: {
    name: 'hatStack',
    role: 'Metal',
    duration: (event) => (event.metalGain > 0 ? 0.2222 : 0),
  },
  partials: {
    name: 'partialStack',
    role: 'Resonances',
    duration: (event) => (event.bank > 0 ? (event.bankDur ?? 0) : 0),
  },
};

function instrumentCode(layer, detail, data) {
  const { start, lines, block, expand } = sourceBlock(detail, data.id);
  const row = layer.querySelector('.codeRow');
  row.querySelector('.lineNo').textContent = start;
  syntax(row.querySelector('code'), lines[0]);
  const filename = detail.querySelector('.filename');
  filename.textContent = 'Whiplash.scd · L' + start;

  function relatedSource(name, title) {
    const helper = document.createElement('details'),
      heading = document.createElement('summary');
    helper.className = 'kernels';
    heading.textContent = title;
    helper.append(heading);
    const listing = sourceBlock(helper, name);
    helper.addEventListener('toggle', () => {
      if (helper.open) listing.expand();
    });
    detail.append(helper);
    return (active) => {
      if (active) listing.expand();
      listing.block.firstElementChild?.classList.toggle('target', active);
      helper.classList.toggle('active', active);
    };
  }

  const notes = data.starts;
  const auxiliaries = [];
  const patches = [auxiliaryPatches[data.id], auxiliaryPatches.partials];
  for (const patch of patches) {
    if (!patch || !notes.some(([, event]) => patch.duration(event) > 0)) continue;
    auxiliaries.push({
      duration: patch.duration,
      highlight: relatedSource(patch.name, patch.role + ' · ' + patch.name),
      functions: helperNames(patch.name),
      current: null,
    });
  }
  const directFns = helperNames(data.id);
  const allFns = new Set(directFns);
  for (const aux of auxiliaries) {
    for (const fn of aux.functions) allFns.add(fn);
  }
  const helpers = new Map();
  for (const fn of allFns) {
    helpers.set(fn, relatedSource(fn, 'Shared function · ' + fn));
  }

  const label = detail.querySelector('.band');
  const params = document.createElement('details'),
    title = document.createElement('summary'),
    values = document.createElement('pre');
  params.className = 'kernels controls';
  title.textContent = 'Parameters at playhead';
  // Keep exact score values readable without a long single-column JSON dump.
  Object.assign(values.style, {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,22ch),1fr))',
    gap: '4px 18px',
  });
  params.append(title, values);
  detail.append(params);
  let longest = 0;
  for (const [, event] of notes) {
    longest = Math.max(longest, event.dur);
    for (const aux of auxiliaries) longest = Math.max(longest, aux.duration(event));
  }
  let last = null,
    lastDry = null,
    note = 0;
  label.textContent = 'Rest';
  function updateParameters() {
    if (!params.open) return;
    if (!last) {
      values.textContent = 'Rest';
      return;
    }
    const controls = document.createDocumentFragment();
    for (const [key, value] of Object.entries(last)) {
      const cell = document.createElement('span');
      const name = document.createElement('span');
      const amount = document.createElement('span');
      cell.style.cssText = 'display:flex;gap:1ch;justify-content:space-between;min-width:0';
      name.className = 'jsVar';
      name.textContent = key;
      amount.className = 'jsNum';
      amount.textContent = String(value);
      cell.append(name, amount);
      controls.append(cell);
    }
    values.replaceChildren(controls);
  }
  params.addEventListener('toggle', updateParameters);

  // Use the newest active note, falling back to a longer overlapping tail.
  function soundingNote(time, aux) {
    for (let i = note; i >= 0; i--) {
      const [onset, event] = notes[i];
      const start = onset / 44100;
      if (time >= start + longest) break;
      const duration = aux ? aux.duration(event) : event.dur;
      if (start <= time && time < start + duration) return event;
    }
    return null;
  }

  // All UGens in a SynthDef run together. Highlight the active declaration.
  function follow(time, frequency, muted = false) {
    const frame = Math.round(44100 * time);
    while (note > 0 && notes[note][0] > frame) note--;
    while (note + 1 < notes.length && notes[note + 1][0] <= frame) note++;
    const dry = !muted && frequency ? soundingNote(time) : null;
    let changed = lastDry !== dry;
    lastDry = dry;
    let event = dry;
    for (const aux of auxiliaries) {
      const extra = muted ? null : soundingNote(time, aux);
      if (extra !== aux.current) {
        aux.highlight(!!extra);
        aux.current = extra;
        changed = true;
      }
      if (!dry && extra && (!event || extra.beat > event.beat)) event = extra;
    }
    if (!changed) return;
    for (const [fn, highlight] of helpers) {
      highlight((!!dry && directFns.has(fn)) ||
        auxiliaries.some((aux) => aux.current && aux.functions.has(fn)));
    }
    expand();
    block.firstElementChild.classList.toggle('target', !!dry);
    if (last === event) return;
    last = event;
    updateParameters();
    if (!event) {
      label.textContent = 'Rest';
      return;
    }
    const pitch = event.hz ?? event.freq;
    const amp = event.velocity ?? event.amp;
    label.textContent = [
      'Beat ' + Number(event.beat.toFixed(3)),
      Number.isFinite(pitch) ? Number(pitch.toFixed(1)) + ' Hz' : '',
      Number.isFinite(amp)
        ? (event.velocity != null ? 'vel ' : 'amp ') + Number(amp.toFixed(3))
        : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  return { follow, expand };
}
function makeLayer(data) {
  const { id, level } = data,
    meta = layerMap[id];
  const layer = $('layerTemplate').content.firstElementChild.cloneNode(true);
  const find = (s) => layer.querySelector(s);
  const row = find('.codeRow'),
    detail = find('.detail'),
    hz = find('.hz'),
    reading = find('.reading');
  layer.dataset.layer = id;
  const toggle = find('.layerSwitch'),
    solo = find('.layerSolo'),
    index = allLayers.indexOf(data);
  toggle.setAttribute('aria-label', meta.name + ' audio');
  solo.setAttribute('aria-label', 'Solo ' + meta.name);
  solo.onclick = () => toggleSolo(index);
  toggle.onclick = () => setMix(mixMask ^ (1 << index));
  detail.id = 'source-' + id;
  row.setAttribute('aria-controls', detail.id);
  row.setAttribute('aria-label', meta.name + ' source code');
  find('.layerName').textContent = meta.name;
  const caption = find('.description');
  if (meta.preset) {
    const reference = document.createElement('details'),
      title = document.createElement('summary');
    reference.className = 'presetView';
    title.className = 'presetName';
    title.textContent = 'Serum reference · ' + meta.preset;
    const image = document.createElement('img');
    image.alt = meta.preset + ' oscillator, filter and envelope settings in the remake tutorial';
    image.decoding = 'async';
    reference.append(title, image);
    reference.addEventListener('toggle', () => {
      if (!reference.open || image.hasAttribute('src')) return;
      const path = 'presets/' + id + '.png';
      image.src =
        typeof assets === 'object' && assets[path] ? 'data:image/png;base64,' + assets[path] : path;
    });
    find('.info').before(reference);
  }
  caption.append(meta.text);
  hz.title = 'Strongest spectral band in this instrument';
  reading.title = 'Stereo RMS over 20 ms';
  const peak = level.indexOf(Math.max(...level)) / fps;
  find('.peak span').textContent = 'Jump to peak · ' + stamp(peak, true);
  find('.peak').onclick = () => jump(peak);
  const { follow, expand } = instrumentCode(layer, detail, data);
  row.onclick = () => {
    if (detail.hidden) expand();
    detail.hidden = !detail.hidden;
    row.setAttribute('aria-expanded', !detail.hidden);
    lastFrame = -1;
    redraw();
  };
  codeLayers.append(layer);
  return { layer, meta, detail, data, hz, reading, toggle, solo, index, follow };
}
const layerViews = config.activity.layers.map(makeLayer);
let lastTrack = -1,
  lastFrame = -1;
$('codeToggle').onclick = () => {
  codeLayers.hidden = !codeLayers.hidden;
  $('codeToggle').setAttribute('aria-expanded', !codeLayers.hidden);
  $('mixBar').hidden = codeLayers.hidden || selected !== 1;
  lastFrame = -1;
  redraw();
};
function showCode(t, track) {
  const frame = clamp(Math.round(t * fps), 0, layerViews[0].data.level.length - 1);
  if (track !== lastTrack) {
    $('codeContext').textContent =
      track === 1
        ? 'Select an instrument to follow its notes'
        : 'Remake code · Switch to Remake to mix';
    renderMixControls(track);
    lastTrack = track;
    lastFrame = -1;
  }
  if (codeLayers.hidden) return;
  // A strike can finish between two 20 ms meter updates, even while seeking.
  if (frame === lastFrame) {
    for (const { detail, data, follow, index } of layerViews) {
      if (!detail.hidden) {
        follow(t, data.hz[frame], track === 1 && !enabled(index));
      }
    }
    return;
  }
  lastFrame = frame;
  for (const { layer, meta, detail, data, hz, reading, index, follow } of layerViews) {
    if (layer.hidden) continue;
    if (track === 1 && !enabled(index)) {
      if (hz.textContent === 'Off') continue;
      layer.style.setProperty('--level', '0');
      layer.classList.remove('sounding');
      hz.textContent = 'Off';
      reading.textContent = 'Muted';
      follow(t, 0, true);
      continue;
    }
    const db = data.level[frame],
      freq = data.hz[frame],
      n = data.count[frame];
    const strength = n ? clamp((db + 60) / 53, 0, 1) : 0;
    const level = strength.toFixed(3);
    if (layer.style.getPropertyValue('--level') !== level)
      layer.style.setProperty('--level', level);
    layer.classList.toggle('sounding', db >= -42 && n > 0);
    const frequency = strength > 0 ? formatHz.format(freq) + ' Hz' : '—';
    if (hz.textContent !== frequency) hz.textContent = frequency;
    if (!detail.hidden) {
      const label = n ? db.toFixed(1) + ' dBFS' : 'Silent';
      if (reading.textContent !== label) reading.textContent = label;
      follow(t, n ? freq : 0);
    }
  }
}
let timelineKey = '',
  lastWave = null;
function draw() {
  const w = canvas.clientWidth,
    h = canvas.clientHeight,
    dy = window.devicePixelRatio || 1;
  if (w <= 0 || h <= 0) return;
  if (canvas.width !== Math.round(w * dy) || canvas.height !== Math.round(h * dy)) {
    canvas.width = Math.round(w * dy);
    canvas.height = Math.round(h * dy);
  }
  const t = dragTo ?? position(),
    pi = Math.round((w * t) / D),
    y = h * 0.44,
    chapterId = chapter(t);
  const audible = active?.index ?? selected;
  if (audible === 1 && customVisual()) mixAnalysis();
  waterfall(t, audible, playSpan());
  showCode(t, audible);
  if (chapterId !== currentSection) {
    currentSection = chapterId;
    $('chapterNow').textContent =
      String(chapterId + 1).padStart(2, '0') + ' / ' + sections[chapterId][1];
    cards.forEach((b, i) => b.setAttribute('aria-current', i === chapterId));
  }
  form.value = String(t);
  const timeText = stamp(t, true);
  if ($('time').value !== timeText || !form.hasAttribute('aria-valuetext')) {
    form.setAttribute('aria-valuetext', timeText);
    $('time').value = timeText;
  }
  // Pixel-snapped playhead. Even at 120 Hz most frames change only the
  // spectrogram and the clock, not the waveform or the section markers.
  const waveform = audible === 1 && customVisual() ? mixWave : config.waves[audible];
  const key = [w, h, dy, pi, loop, loopId, mixRevision].join(',');
  if (key === timelineKey && waveform === lastWave) return;
  timelineKey = key;
  lastWave = waveform;
  g.setTransform(dy, 0, 0, dy, 0, 0);
  g.clearRect(0, 0, w, h);
  if (loop === 'section') {
    const [x1, x2] = bounds(loopId).map((v) => Math.round((w * v) / D));
    g.fillStyle = accent + '1d';
    g.fillRect(x1, 0, x2 - x1, h - 20);
    g.fillStyle = accent;
    g.fillRect(x1, 0, x2 - x1, 2);
  }
  g.fillStyle = '#ffffff12';
  for (const [time] of sections.slice(1)) g.fillRect(Math.round((time / D) * w), 0, 1, h - 21);
  const bars = Math.floor(w / (w > 600 ? 2.8 : 2.3)),
    step = w / bars;
  for (let i = 0; i < bars; i++) {
    const from = Math.floor((i * waveform.length) / bars),
      to = Math.floor(((i + 1) * waveform.length) / bars);
    let high = 0,
      avg = 0;
    for (let n = from; n < to; n++) {
      const k = waveform[n];
      high = Math.max(high, k);
      avg += k;
    }
    const height = Math.max(1, ((high * 0.24 + (0.76 * avg) / (to - from)) / 255) * (y - 6));
    g.fillStyle = i * step < pi ? accent : '#a2a7b1';
    g.fillRect(i * step, y - height, step - 0.9, height * 2);
  }
  g.fillStyle = '#9297a2';
  const interval = w < 500 ? 60 : 30;
  g.font = '10px ui-monospace, Menlo, monospace';
  for (let sec = 0; sec < D; sec += interval) {
    const x = (sec / D) * w;
    if (w - x < 57) break;
    g.textAlign = sec ? 'center' : 'left';
    g.fillText(stamp(sec), sec ? x : 9, h - 7);
  }
  g.textAlign = 'right';
  g.fillText(stamp(D), w - 9, h - 7);
  g.fillStyle = '#fff';
  g.fillRect(clamp(pi, 0, w - 1.5), 0, 1.5, h - 20);
  g.beginPath();
  g.moveTo(pi - 4, 0);
  g.lineTo(pi + 4, 0);
  g.lineTo(pi, 6);
  g.fill();
}
function redraw() {
  if (ticket) return;
  function tick() {
    ticket = 0;
    draw();
    if (active) ticket = requestAnimationFrame(tick);
  }
  ticket = requestAnimationFrame(tick);
}
function feedback(message = '', error = false) {
  $('state').classList.toggle('error', error);
  $('state').textContent = message;
  $('play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('playIcon').setAttribute('d', playing ? 'M5 4h5v16H5zM14 4h5v16h-5z' : 'M6 3L21 12L6 21Z');
  $('part').setAttribute('aria-pressed', loop === 'section');
  $('all').setAttribute('aria-pressed', loop === 'all');
  labels.forEach((b, i) => b.setAttribute('aria-pressed', i === selected));
  redraw();
}
// The media playback category keeps music on the iOS media volume path.
// Unlock inside the actual Play gesture, before fetching or decoding audio.
const ios =
  /iP(ad|hone|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let mediaOutput = null;
function getContext() {
  if (ctx && ctx.state !== 'closed') return;
  let musicSession = false;
  try {
    if (navigator.audioSession) {
      navigator.audioSession.type = 'playback';
      musicSession = navigator.audioSession.type === 'playback';
    }
  } catch {}
  const AC = window.AudioContext || window.webkitAudioContext;
  try {
    ctx = new AC({ sampleRate: 44100 });
  } catch {
    ctx = new AC();
  }
  master = ctx.createGain();
  master.gain.value = muted ? 0 : Number(volume.value);
  // Earlier iOS releases lack Audio Session. Use a native media sink for
  // the same synchronized mix, without relying on HTTP range support.
  if (ios && !musicSession && ctx.createMediaStreamDestination) {
    const stream = ctx.createMediaStreamDestination();
    mediaOutput = new Audio();
    mediaOutput.setAttribute('playsinline', '');
    mediaOutput.srcObject = stream.stream;
    master.connect(stream);
  } else master.connect(ctx.destination);
  ctx.onstatechange = () => {
    if (playing && active && ctx.state === 'interrupted') {
      pause();
      feedback('Playback interrupted. Tap Play to resume.');
    }
  };
}
async function unlock() {
  getContext();
  if (active && ctx.state === 'running' && !mediaOutput?.paused) return;
  const resume = ctx.resume();
  const prime = ctx.createBufferSource();
  prime.buffer = ctx.createBuffer(1, 128, ctx.sampleRate);
  prime.connect(master);
  prime.onended = () => prime.disconnect();
  prime.start();
  const native = mediaOutput?.play();
  let timer;
  try {
    await Promise.race([
      Promise.all([resume, native]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Audio suspended')), 4500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function decode(i) {
  if (cache.has(i)) return cache.get(i);
  if (ios) cache.clear();
  const promise = (async () => {
    if (i === 1) throw Error('Remake requires the instrument mixer');
    const response = await fetch(i === 0 ? 'original.mp3' : 'ref-backing.mp3');
    if (!response.ok) throw Error('Track unavailable (' + response.status + ')');
    const audio = await ctx.decodeAudioData(await response.arrayBuffer());
    if (Math.abs(audio.duration - D) > 0.1) throw Error('Unexpected duration');
    return audio;
  })();
  cache.set(i, promise);
  promise.catch(() => {
    if (cache.get(i) === promise) cache.delete(i);
  });
  return promise;
}
async function prefetch(id) {
  if (ios) return;
  for (const i of names.keys()) {
    if (id !== version || !playing) return;
    if (i !== 1 && !cache.has(i))
      try {
        await decode(i);
      } catch {}
  }
}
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

// The UI dispatches at most one request at a time. Transfer each block
// rather than copying its 32 planar channels through structured cloning.
function synthesisWorker() {
  let render;
  self.onmessage = async ({ data }) => {
    try {
      if (data.binary) {
        render = await createRenderer(data.binary);
        self.postMessage({ ready: true });
      } else {
        const pcm = render(data.start, data.length);
        self.postMessage({ pcm }, [pcm.buffer]);
      }
    } catch (error) {
      self.postMessage({ error: error.message || String(error) });
    }
  };
}

const studioRate = 44100,
  blockSize = 4,
  blockFrames = studioRate * blockSize;
const numFrames = Math.round(D * studioRate),
  blockCount = Math.ceil(numFrames / blockFrames);
const blocks = new Map();
let engine = null,
  pipeline = Promise.resolve();
function blockAt(t) {
  return Math.min(Math.floor(t / blockSize), blockCount - 1);
}

async function startEngine() {
  async function read(path) {
    const response = await fetch(path);
    if (!response.ok) throw Error('Could not read ' + path);
    return response.arrayBuffer();
  }
  const binary = await read('engine.wasm');
  const blob = new Blob([createRenderer.toString(), '\n(', synthesisWorker.toString(), ')()'], {
    type: 'text/javascript',
  });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url);
  function request(message, transfer = []) {
    return new Promise((resolve, reject) => {
      worker.onerror = (e) => reject(Error(e.message || 'Synthesis worker unavailable'));
      worker.onmessageerror = () => reject(Error('Invalid synthesis worker message'));
      worker.onmessage = ({ data }) => {
        if (data.error) reject(Error(data.error));
        else resolve(data.pcm);
      };
      worker.postMessage(message, transfer);
    });
  }
  try {
    await request({ binary }, [binary]);
  } catch (e) {
    worker.terminate();
    throw e;
  } finally {
    URL.revokeObjectURL(url);
  }
  return { request, close: () => worker.terminate() };
}

// Preserve the full indexed bus bank for offline inspection. Blocks of
// silence share one zero buffer per length, including the partial last block.
const zeroBuffers = new Map();
function stereoBuses(pcm, frames) {
  const parts = [];
  for (let i = 0; i < allLayers.length; i++) {
    const at = 2 * i * frames,
      end = at + 2 * frames;
    let k = at;
    while (k < end && pcm[k] === 0) k++;
    const silent = k === end;
    const buffer =
      (silent && zeroBuffers.get(frames)) ||
      new AudioBuffer({ length: frames, numberOfChannels: 2, sampleRate: studioRate });
    if (silent) zeroBuffers.set(frames, buffer);
    else {
      buffer.copyToChannel(pcm.subarray(at, at + frames), 0);
      buffer.copyToChannel(pcm.subarray(at + frames, end), 1);
    }
    parts.push({ buffer, trim: 0, silent });
  }
  return parts;
}

// Keep worker dispatch serial so obsolete seeks can be skipped before they
// spend time rendering. A request from the active voice remains valid while
// the next track is preparing, preserving the A/B clock.
function getBlock(index, request) {
  if (!Number.isInteger(index) || index < 0 || index >= blockCount)
    throw RangeError('Block out of range');
  const cached = blocks.get(index);
  if (cached) {
    blocks.delete(index);
    blocks.set(index, cached);
    if (
      cached.request !== undefined &&
      (request === undefined || request === version || cached.request !== version)
    )
      cached.request = request;
    return cached.promise;
  }
  const job = { request };
  const obsolete = () =>
    job.request !== undefined && job.request !== version && job.request !== active?.request;
  function discard() {
    if (blocks.get(index) === job) blocks.delete(index);
  }
  job.promise = pipeline.then(async () => {
    if (obsolete()) {
      discard();
      return null;
    }
    if (!engine) engine = await startEngine();
    if (obsolete()) {
      discard();
      return null;
    }
    const start = index * blockFrames,
      length = Math.min(blockFrames, numFrames - start);
    let pcm;
    try {
      pcm = await engine.request({ start, length });
    } catch (e) {
      engine.close();
      engine = null;
      throw e;
    }
    if (obsolete()) {
      discard();
      return null;
    }
    return stereoBuses(pcm, length);
  });
  pipeline = job.promise.then(() => {}, discard);
  blocks.set(index, job);
  if (blocks.size > 3) blocks.delete(blocks.keys().next().value);
  return job.promise;
}

function priming(buffer, expected) {
  return buffer.duration - expected >= 1104 / 44100 ? 1105 / 44100 : 0;
}
function finish(voice) {
  if (voice !== active) return;
  active = null;
  cursor = 0;
  playing = false;
  version++;
  mediaOutput?.pause();
  feedback();
}
function release(voice, when) {
  if (!voice) return;
  clearTimeout(voice.timer);
  voice.gain.gain.cancelScheduledValues(when);
  voice.gain.gain.setValueAtTime(voice.gain.gain.value, when);
  voice.gain.gain.linearRampToValueAtTime(0, when + 0.013);
  for (const node of voice.nodes) {
    node.onended = () => node.disconnect();
    try {
      node.stop(when + 0.015);
    } catch {}
  }
}
function pause() {
  version++;
  playing = false;
  cursor = position();
  if (active) {
    release(active, ctx.currentTime);
    active = null;
  }
  mediaOutput?.pause();
  feedback();
}
function startPreview(voice, buffer) {
  const { when, offset, span } = voice,
    node = ctx.createBufferSource();
  const trim = priming(buffer, D);
  voice.node = node;
  voice.nodes.add(node);
  node.buffer = buffer;
  if (span) {
    node.loop = true;
    node.loopStart = span[0] + trim;
    node.loopEnd = Math.min(buffer.duration, span[1] + trim);
  }
  node.connect(voice.gain);
  node.onended = () => {
    node.disconnect();
    finish(voice);
  };
  node.start(when, offset + trim);
}
function interval(offset, span) {
  const index = blockAt(offset),
    limit = span?.[1] ?? D;
  const stop = Math.min((index + 1) * blockSize, limit);
  const next = stop >= limit ? (span?.[0] ?? null) : stop;
  const first = Math.round(offset * studioRate),
    end = Math.round(stop * studioRate);
  return {
    next,
    from: (first - index * blockFrames) / studioRate,
    duration: (end - first) / studioRate,
  };
}
function queueBlock(voice, parts, offset, when) {
  const { next, from, duration } = interval(offset, voice.span);
  if (ctx.sampleRate === studioRate) {
    // If a binary64 division lands a fraction below an integer frame, the
    // Web Audio source can interpolate between adjacent 32-bit samples.
    const frame = Math.round(when * studioRate);
    when = frame / studioRate;
    if (when * studioRate < frame) when += when * Number.EPSILON;
  }
  const at = when + duration;
  // All instruments share the sample clock. Let complete buffers end
  // naturally so a rounded duration cannot drop the last sample.
  // Keep every audible buffer connected even while muted so a live toggle
  // never needs to restart playback. A silent final block still needs a
  // clock source for the ended event.
  const clockBus =
    next === null
      ? Math.max(
          0,
          parts.findIndex((part) => !part.silent),
        )
      : -1;
  if (duration > 0)
    parts.forEach(({ buffer, silent }, i) => {
      if (silent && i !== clockBus) return;
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(voice.buses[i]);
      voice.nodes.add(node);
      node.onended = () => {
        node.disconnect();
        voice.nodes.delete(node);
        if (i === clockBus) finish(voice);
      };
      if (from + duration >= buffer.duration - 0.5 / studioRate) node.start(when, from);
      else node.start(when, from, duration);
    });
  if (next === null) {
    if (!duration) finish(voice);
    return;
  }
  voice.timer = setTimeout(
    async () => {
      if (active !== voice) return;
      try {
        const chunk = await getBlock(blockAt(next), voice.request);
        if (active !== voice) return;
        if (ctx.currentTime > at - 0.01) {
          // Rejoin the live timeline after suspension, on the same sample
          // for all sixteen instruments.
          if (voice.request === version) schedule(position());
          return;
        }
        queueBlock(voice, chunk, next, at);
      } catch (e) {
        if (active === voice && voice.request === version) {
          pause();
          feedback('Synthesis interrupted. Tap Play to retry.', true);
          console.error(e);
        }
      }
    },
    Math.max(0, (at - ctx.currentTime - 7.5) * 1000),
  );
}
function startMix(voice, parts) {
  voice.buses = parts.map((_, i) => {
    const bus = ctx.createGain();
    bus.gain.value = +enabled(i);
    bus.connect(voice.gain);
    return bus;
  });
  queueBlock(voice, parts, voice.offset, voice.when);
}
function resolveOffset(target, when, span) {
  let t = target ?? position(when);
  if (t >= D - 0.001) t = 0;
  if (span && (t < span[0] || t >= span[1])) t = span[0];
  return t;
}
async function schedule(target = null) {
  const id = ++version,
    track = selected,
    mix = track === 1;
  playing = true;
  const slow = setTimeout(() => {
    if (id === version)
      feedback(mix ? 'Synthesizing instruments…' : 'Loading ' + names[track].toLowerCase() + '…');
  }, 140);
  feedback();
  try {
    await unlock();
    if (id !== version) return;
    if (ios && mix) cache.clear();
    const span = playSpan();
    let when, offset, data;
    // When switching from a reference, leave its clock running until the
    // corresponding instruments are ready. A jump near a boundary needs
    // the next block as well to avoid a gap immediately after the jump.
    let primed = -1;
    for (;;) {
      const index = blockAt(resolveOffset(target, ctx.currentTime + 0.035, span));
      data = await (mix ? getBlock(index, id) : decode(track));
      if (id !== version) return;
      when = Math.ceil((ctx.currentTime + 0.035) * ctx.sampleRate) / ctx.sampleRate;
      offset = resolveOffset(target, when, span);
      if (!mix) break;
      if (blockAt(offset) !== index) continue;
      const { next, duration } = interval(offset, span);
      if (next === null || duration > 2.25 || blockAt(next) === index || blockAt(next) === primed)
        break;
      primed = blockAt(next);
      await getBlock(primed, id);
      if (id !== version) return;
    }
    const gain = ctx.createGain();
    gain.connect(master);
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(config.trim[track], when + 0.013);
    const voice = { index: track, request: id, mix, gain, span, when, offset, nodes: new Set() };
    if (mix) startMix(voice, data);
    else startPreview(voice, data);
    release(active, when);
    active = voice;
    feedback();
    if (!ios) setTimeout(() => prefetch(id), 90);
  } catch (error) {
    if (id !== version) return;
    pause();
    feedback(
      ctx?.state !== 'running'
        ? 'Audio paused. Tap Play to enable sound.'
        : mix
          ? 'Could not synthesize the score. Tap Play to retry.'
          : 'Audio could not load. Tap Play to retry.',
      true,
    );
    console.error(error);
  } finally {
    clearTimeout(slow);
  }
}
function choose(i) {
  if (selected === i) return;
  selected = i;
  if (playing) schedule();
  else feedback();
}
function jump(t) {
  t = clamp(t, 0, D);
  if (loop === 'section') loopId = chapter(t);
  if (playing) schedule(t);
  else {
    cursor = t;
    feedback();
  }
}
function toggleLoop(kind) {
  loop = loop === kind ? 'off' : kind;
  loopId = chapter(position());
  if (playing) schedule();
  else feedback();
}
function toggle() {
  if (playing) pause();
  else schedule();
}
function updateVolume() {
  const silent = muted || Number(volume.value) === 0;
  $('speaker').setAttribute(
    'd',
    silent ? 'M16 9l6 6m0-6-6 6' : 'M16 8a6 6 0 010 8m3-11a10 10 0 010 14',
  );
  $('mute').setAttribute('aria-label', silent ? 'Unmute' : 'Mute');
  $('mute').setAttribute('aria-pressed', silent);
  if (master) master.gain.setTargetAtTime(silent ? 0 : Number(volume.value), ctx.currentTime, 0.01);
}
$('mute').onclick = () => {
  if (Number(volume.value) === 0) {
    volume.value = '.78';
    muted = false;
  } else muted = !muted;
  updateVolume();
};
volume.oninput = () => {
  muted = false;
  updateVolume();
};
$('play').onclick = toggle;
$('play').disabled = false;
$('prev').onclick = () => jump(sections[Math.max(0, chapter(position()) - 1)][0]);
$('next').onclick = () => jump(sections[Math.min(sections.length - 1, chapter(position()) + 1)][0]);
$('part').onclick = () => toggleLoop('section');
$('all').onclick = () => toggleLoop('all');
form.oninput = () => {
  dragTo = Number(form.value);
  if (!seekTick)
    seekTick = requestAnimationFrame(() => {
      seekTick = 0;
      const t = dragTo;
      dragTo = null;
      jump(t);
    });
};
form.onpointermove = (e) => {
  const rect = form.getBoundingClientRect(),
    px = e.clientX - rect.left,
    t = clamp((px / rect.width) * D, 0, D);
  $('tip').style.left = clamp(px, 70, rect.width - 70) + 'px';
  $('tip').textContent = stamp(t, true) + ' · ' + sections[chapter(t)][1];
};
form.onpointerleave = () => {
  $('tip').textContent = '';
};
window.addEventListener('pointerdown', () => {
  tabNav = false;
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') tabNav = true;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase(),
    n = keys.indexOf(k);
  if (n !== -1) choose(n);
  else if (k === 'l' && !e.repeat) toggleLoop('section');
  else if (k === 'r' && !e.repeat) toggleLoop('all');
  else if (k === 'm' && !e.repeat) $('mute').click();
  else if (e.code === 'Space') {
    // Keep native keyboard activation for buttons reached via Tab.
    if (tabNav && e.target.tagName === 'BUTTON' && e.target !== $('play')) return;
    e.preventDefault();
    if (!e.repeat) toggle();
  } else if ((k === 'arrowright' || k === 'arrowleft') && e.target !== volume) {
    e.preventDefault();
    jump(position() + (k === 'arrowright' ? 5 : -5));
  }
});
window.addEventListener('resize', redraw);
feedback();
