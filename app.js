/* Harbor Heat '86 — Sound Garden Client (100% offline, instant streaming + cached waveforms) */
(() => {
  const POTION_DEFS = [
    { id: 'tape', label: 'Tape Pitch', color: '#f59e0b', rgb: [245, 158, 11], desc: 'Slow/deep ↔ analog tape' },
    { id: 'reverb', label: 'Harbor Reverb', color: '#38bdf8', rgb: [56, 189, 248], desc: 'Dry ↔ cavernous' },
    { id: 'grit', label: 'Grit Drive', color: '#f43f5e', rgb: [244, 63, 94], desc: 'Clean ↔ saturated' },
    { id: 'muffle', label: 'Muffle Filter', color: '#a78bfa', rgb: [167, 139, 250], desc: 'Bright ↔ underwater' },
    { id: 'echo', label: 'Alley Echo', color: '#34d399', rgb: [52, 211, 153], desc: 'Tight ↔ repeating' },
  ];

  const BUCKET_COLORS = [
    '#38bdf8', '#22d3ee', '#f43f5e', '#f59e0b', '#a78bfa', '#34d399',
    '#fb7185', '#fb923c', '#60a5fa', '#e879f9', '#4ade80',
  ];

  // Single persistent streaming <audio> element for zero-wait previews
  const dockAudio = new Audio();
  dockAudio.preload = 'auto';

  // Offscreen canvas cache for static waveform + trim + fades
  const waveCacheCanvas = document.createElement('canvas');
  waveCacheCanvas.width = 900;
  waveCacheCanvas.height = 84;
  let waveCacheDirty = true;

  const state = {
    catalog: { folders: [], buckets: [], topTags: [], items: [], presets: [], total: 0 },
    audioCtx: null,
    reverbIR: null,
    liveBus: null,          // persistent Web Audio Potions bus for dockAudio
    audioUnlocked: false,
    bufferCache: new Map(), // used only for Forge playback & WAV exports
    peaksCache: new Map(),  // id -> { duration, peaks }
    peaksAbort: null,
    activeId: null,
    activePeaks: null,
    activeDuration: 0,
    trimStart: 0,
    trimEnd: 1,
    fadeIn: 0,
    fadeOut: 0,
    playheadRAF: null,
    playheadFrac: null,
    forgeSources: [],
    forgeLanes: [],
    forgeClips: [],
    forgeLaneMeta: Array.from({ length: 6 }, () => ({ muted: false, solo: false })),
    forgeSelectedUid: null,
    forgeKnife: false,
    forgePlayhead: 0,
    forgePlaying: false,
    forgePlayStartCtx: 0,
    forgePlayStartOffset: 0,
    forgePlayRAF: null,
    forgeRange: null,
    forgeHistory: [],
    forgeRedo: [],
    forgeDroplets: [],
    forgeDragPotionId: null,
    forgeHoverDropUid: null,
    forgePopoverUid: null,
    forgeDryHoldUid: null,
    forgeNextUid: 1,
    potions: { tape: 0, reverb: 0, grit: 0, muffle: 0, echo: 0 },
    readOnly: false,
    libLimit: 120,
    libDirty: true,
    gardenMode: 'buckets',
    pourTimer: null,
    pouringWrap: null,
    dragTrim: false,
    dragAnchor: 0,
    voiceBuffer: null,
    searchTimer: null,
  };

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function setHoverBar(text, ready = true) {
    const bar = $('#garden-hover-bar');
    if (!bar) return;
    bar.textContent = text;
    bar.classList.toggle('ready', ready);
  }

  function buildImpulse(ctx, dur, decay) {
    const len = Math.floor(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
      }
    }
    return buf;
  }

  function makeDistortionCurve(amount) {
    const k = amount * 60;
    const n = 256;
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      curve[i] = ((3 + k) * x * 20 * (Math.PI / 180)) / (Math.PI + k * Math.abs(x));
    }
    return curve;
  }

  function potionRate(p) {
    return Math.max(0.25, 1 - p.tape * 0.45);
  }

  function ensureAudio() {
    if (!state.audioCtx) {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      state.audioCtx = ctx;
      state.reverbIR = buildImpulse(ctx, 2.2, 2.8);

      // Build persistent live Potions bus once and attach dockAudio
      const src = ctx.createMediaElementSource(dockAudio);
      const env = ctx.createGain();
      env.gain.value = 0.9;

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 18000;
      filter.Q.value = 0.8;

      const shaper = ctx.createWaveShaper();
      shaper.curve = null;
      shaper.oversample = '2x';

      const dryGain = ctx.createGain();
      dryGain.gain.value = 1.0;

      const convolver = ctx.createConvolver();
      convolver.buffer = state.reverbIR;
      const revWet = ctx.createGain();
      revWet.gain.value = 0.0;

      const delay = ctx.createDelay(1.0);
      delay.delayTime.value = 0.2;
      const delayFb = ctx.createGain();
      delayFb.gain.value = 0.0;
      const delayWet = ctx.createGain();
      delayWet.gain.value = 0.0;

      const master = ctx.createGain();
      master.gain.value = 0.92;

      src.connect(env).connect(filter).connect(shaper);
      shaper.connect(dryGain).connect(master);
      shaper.connect(convolver).connect(revWet).connect(master);
      shaper.connect(delay);
      delay.connect(delayFb).connect(delay);
      delay.connect(delayWet).connect(master);
      master.connect(ctx.destination);

      state.liveBus = { env, filter, shaper, dryGain, revWet, delay, delayFb, delayWet, master };
      updateLivePotions();
    }
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();
    if (!state.audioUnlocked) {
      state.audioUnlocked = true;
    }
    return state.audioCtx;
  }

  function updateLivePotions() {
    const p = state.potions;
    dockAudio.playbackRate = potionRate(p);
    if (!state.liveBus || !state.audioCtx) return;
    const t = state.audioCtx.currentTime;
    const bus = state.liveBus;

    const cutoff = p.muffle > 0.01 ? 18000 * Math.pow(240 / 18000, p.muffle) : 20000;
    bus.filter.frequency.setTargetAtTime(cutoff, t, 0.03);
    bus.filter.Q.setTargetAtTime(0.8 + p.muffle * 3.5, t, 0.03);

    bus.shaper.curve = p.grit > 0.01 ? makeDistortionCurve(p.grit * 1.4) : null;
    bus.dryGain.gain.setTargetAtTime(1 - p.reverb * 0.45, t, 0.03);
    bus.revWet.gain.setTargetAtTime(p.reverb * 0.9, t, 0.03);

    bus.delay.delayTime.setTargetAtTime(0.16 + p.echo * 0.24, t, 0.04);
    bus.delayFb.gain.setTargetAtTime(p.echo > 0.01 ? Math.min(0.75, p.echo * 0.68) : 0, t, 0.03);
    bus.delayWet.gain.setTargetAtTime(p.echo * 0.55, t, 0.03);
  }

  // Unlock Web Audio on first user interaction anywhere
  const unlockOnce = () => {
    ensureAudio();
    document.removeEventListener('pointerdown', unlockOnce);
  };
  document.addEventListener('pointerdown', unlockOnce, { passive: true });

  // Single global mouseup/touchend for Potion pouring (no listener leaks)
  const stopPourGlobal = () => {
    if (state.pourTimer) {
      clearInterval(state.pourTimer);
      state.pourTimer = null;
    }
    if (state.pouringWrap) {
      state.pouringWrap.classList.remove('pouring');
      state.pouringWrap = null;
    }
  };
  window.addEventListener('mouseup', stopPourGlobal);
  window.addEventListener('touchend', stopPourGlobal);

  // Offline Potions connector (for Forge playback & WAV exports)
  function connectPotions(ctx, sourceNode, destNode, potions, irBuffer) {
    let node = sourceNode;
    if (potions.muffle > 0.01) {
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 18000 * Math.pow(240 / 18000, potions.muffle);
      f.Q.value = 0.8 + potions.muffle * 3.5;
      node.connect(f);
      node = f;
    }
    if (potions.grit > 0.01) {
      const shaper = ctx.createWaveShaper();
      shaper.curve = makeDistortionCurve(potions.grit * 1.4);
      shaper.oversample = '2x';
      node.connect(shaper);
      node = shaper;
    }
    const dry = ctx.createGain();
    dry.gain.value = 1 - potions.reverb * 0.45;
    node.connect(dry).connect(destNode);
    if (potions.reverb > 0.01) {
      const conv = ctx.createConvolver();
      conv.buffer = irBuffer || buildImpulse(ctx, 2.2, 2.8);
      const wet = ctx.createGain();
      wet.gain.value = potions.reverb * 0.9;
      node.connect(conv).connect(wet).connect(destNode);
    }
    if (potions.echo > 0.01) {
      const delay = ctx.createDelay(1.0);
      delay.delayTime.value = 0.16 + potions.echo * 0.24;
      const fb = ctx.createGain();
      fb.gain.value = Math.min(0.75, potions.echo * 0.68);
      const wet = ctx.createGain();
      wet.gain.value = potions.echo * 0.55;
      node.connect(delay);
      delay.connect(fb).connect(delay);
      delay.connect(wet).connect(destNode);
    }
  }

  function getActiveClipStack(clip) {
    if (!clip || !Array.isArray(clip.fx)) return null;
    const active = clip.fx.filter((f) => f && f.on && f.mix > 0.01);
    return active.length ? active : null;
  }

  function stackTapeRate(fxStack) {
    let tape = 0;
    if (Array.isArray(fxStack)) {
      fxStack.forEach((f) => {
        if (f && f.on && f.id === 'tape') tape += f.mix;
      });
    }
    return Math.max(0.25, 1 - Math.min(1.2, tape) * 0.45);
  }

  function connectPotionStack(ctx, sourceNode, destNode, fxStack, irBuffer) {
    let node = sourceNode;
    const ir = irBuffer || buildImpulse(ctx, 2.2, 2.8);
    (fxStack || []).forEach((item) => {
      if (!item || !item.on || item.mix <= 0.01) return;
      const amt = Math.max(0, Math.min(1, item.mix));
      if (item.id === 'muffle') {
        const f = ctx.createBiquadFilter();
        f.type = 'lowpass';
        f.frequency.value = 18000 * Math.pow(240 / 18000, amt);
        f.Q.value = 0.8 + amt * 3.5;
        node.connect(f);
        node = f;
      } else if (item.id === 'grit') {
        const shaper = ctx.createWaveShaper();
        shaper.curve = makeDistortionCurve(amt * 1.4);
        shaper.oversample = '2x';
        node.connect(shaper);
        node = shaper;
      } else if (item.id === 'reverb') {
        const merge = ctx.createGain();
        const dry = ctx.createGain();
        dry.gain.value = 1 - amt * 0.45;
        const conv = ctx.createConvolver();
        conv.buffer = ir;
        const wet = ctx.createGain();
        wet.gain.value = amt * 0.9;
        node.connect(dry).connect(merge);
        node.connect(conv).connect(wet).connect(merge);
        node = merge;
      } else if (item.id === 'echo') {
        const merge = ctx.createGain();
        const dry = ctx.createGain();
        dry.gain.value = 1.0;
        const delay = ctx.createDelay(1.0);
        delay.delayTime.value = 0.16 + amt * 0.24;
        const fb = ctx.createGain();
        fb.gain.value = Math.min(0.75, amt * 0.68);
        const wet = ctx.createGain();
        wet.gain.value = amt * 0.55;
        node.connect(dry).connect(merge);
        node.connect(delay);
        delay.connect(fb).connect(delay);
        delay.connect(wet).connect(merge);
        node = merge;
      }
    });
    node.connect(destNode);
  }

  const reversedBufferCache = new WeakMap();
  function getReversedBuffer(ctx, buf) {
    if (reversedBufferCache.has(buf)) return reversedBufferCache.get(buf);
    const rev = ctx.createBuffer(buf.numberOfChannels, buf.length, buf.sampleRate);
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const src = buf.getChannelData(ch);
      const dst = rev.getChannelData(ch);
      for (let i = 0, n = src.length; i < n; i++) {
        dst[i] = src[n - 1 - i];
      }
    }
    reversedBufferCache.set(buf, rev);
    return rev;
  }

  function snapZeroCrossing(data, idx) {
    const win = 400;
    const clamped = Math.max(0, Math.min(data.length - 1, idx));
    const lo = Math.max(1, clamped - win);
    const hi = Math.min(data.length - 1, clamped + win);
    let best = clamped;
    let bestDist = Infinity;
    for (let i = lo; i <= hi; i++) {
      const prev = data[i - 1];
      const cur = data[i];
      if ((prev <= 0 && cur >= 0) || (prev >= 0 && cur <= 0)) {
        const d = Math.abs(i - clamped);
        if (d < bestDist) { bestDist = d; best = i; }
      }
    }
    return best;
  }

  async function fetchPeaks(id, signal = undefined) {
    if (state.peaksCache.has(id)) return state.peaksCache.get(id);
    const res = await fetch(`/api/peaks/${id}`, signal ? { signal } : undefined);
    if (!res.ok) return { duration: null, peaks: null };
    const data = await res.json();
    if (state.peaksCache.size > 300) {
      state.peaksCache.delete(state.peaksCache.keys().next().value);
    }
    state.peaksCache.set(id, data);
    return data;
  }

  async function fetchBuffer(id) {
    if (state.bufferCache.has(id)) return state.bufferCache.get(id);
    const ctx = ensureAudio();
    const res = await fetch(`/api/audio/${id}`);
    if (!res.ok) throw new Error('Audio fetch failed');
    const arr = await res.arrayBuffer();
    const buf = await ctx.decodeAudioData(arr);
    if (state.bufferCache.size > 16) {
      state.bufferCache.delete(state.bufferCache.keys().next().value);
    }
    state.bufferCache.set(id, buf);
    return buf;
  }

  function stopPlayhead() {
    if (state.playheadRAF) {
      cancelAnimationFrame(state.playheadRAF);
      state.playheadRAF = null;
    }
    state.playheadFrac = null;
  }

  function blitWaveform() {
    const canvas = $('#waveform-canvas');
    const ctx = canvas.getContext('2d');
    if (waveCacheDirty) {
      rebuildWaveCache();
      waveCacheDirty = false;
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(waveCacheCanvas, 0, 0);
    if (state.playheadFrac !== null) {
      const px = state.playheadFrac * canvas.width;
      ctx.strokeStyle = '#facc15';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, canvas.height);
      ctx.stroke();
    }
  }

  function rebuildWaveCache() {
    const ctx = waveCacheCanvas.getContext('2d');
    const w = waveCacheCanvas.width;
    const h = waveCacheCanvas.height;
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    ctx.fillRect(0, 0, w, h);

    const x1 = state.trimStart * w;
    const x2 = state.trimEnd * w;
    ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
    ctx.fillRect(x1, 0, Math.max(1, x2 - x1), h);

    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#38bdf8';
    const peaks = state.activePeaks;
    if (peaks && peaks.length) {
      const barW = w / peaks.length;
      ctx.fillStyle = accent;
      for (let i = 0; i < peaks.length; i++) {
        const amp = Math.max(0.02, peaks[i] || 0);
        const bh = amp * (h - 6);
        const y = (h - bh) * 0.5;
        ctx.fillRect(i * barW, y, Math.max(1, barW - 0.8), bh);
      }
    } else if (state.activeId) {
      // Subtle center line for non-WAV files while streaming
      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.45;
      ctx.beginPath();
      ctx.moveTo(0, h * 0.5);
      ctx.lineTo(w, h * 0.5);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Fade-in & fade-out overlays
    const selW = Math.max(1, x2 - x1);
    const fiW = Math.min(selW * 0.49, state.fadeIn * selW * 0.45);
    const foW = Math.min(selW * 0.49, state.fadeOut * selW * 0.45);
    if (fiW > 1) {
      ctx.fillStyle = 'rgba(0,0,0,0.42)';
      ctx.beginPath();
      ctx.moveTo(x1, 0); ctx.lineTo(x1 + fiW, 0); ctx.lineTo(x1, h); ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x1, h); ctx.lineTo(x1 + fiW, 0); ctx.stroke();
    }
    if (foW > 1) {
      ctx.fillStyle = 'rgba(0,0,0,0.42)';
      ctx.beginPath();
      ctx.moveTo(x2, 0); ctx.lineTo(x2 - foW, 0); ctx.lineTo(x2, h); ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x2 - foW, 0); ctx.lineTo(x2, h); ctx.stroke();
    }

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x1, 0); ctx.lineTo(x1, h);
    ctx.moveTo(x2, 0); ctx.lineTo(x2, h);
    ctx.stroke();

    const dur = state.activeDuration || (Number.isFinite(dockAudio.duration) ? dockAudio.duration : 0);
    if (dur > 0) {
      $('#trim-readout').textContent = `${(state.trimStart * dur).toFixed(2)}s – ${(state.trimEnd * dur).toFixed(2)}s (${((state.trimEnd - state.trimStart) * dur).toFixed(2)}s)`;
    } else {
      $('#trim-readout').textContent = 'Streaming...';
    }
  }

  function drawWaveform() {
    waveCacheDirty = true;
    blitWaveform();
  }

  function startPlayhead() {
    stopPlayhead();
    const tick = () => {
      if (dockAudio.paused || dockAudio.ended) {
        stopPlayhead();
        blitWaveform();
        return;
      }
      const dur = state.activeDuration || (Number.isFinite(dockAudio.duration) ? dockAudio.duration : 0);
      if (dur > 0) {
        const startSec = state.trimStart * dur;
        const endSec = Math.max(startSec + 0.05, state.trimEnd * dur);
        const cur = dockAudio.currentTime;

        // Enforce live fade-in / fade-out envelope on dockAudio
        if (state.liveBus && state.audioCtx && !$('#dock-loop').checked) {
          const span = Math.max(0.05, endSec - startSec);
          const pos = Math.max(0, cur - startSec);
          const fi = Math.min(span * 0.49, state.fadeIn * span * 0.45);
          const fo = Math.min(span * 0.49, state.fadeOut * span * 0.45);
          let g = 0.9;
          if (fi > 0.005 && pos < fi) g = 0.9 * (pos / fi);
          else if (fo > 0.005 && pos > span - fo) g = 0.9 * Math.max(0, (span - pos) / fo);
          state.liveBus.env.gain.setTargetAtTime(g, state.audioCtx.currentTime, 0.01);
        } else if (state.liveBus && state.audioCtx) {
          state.liveBus.env.gain.setTargetAtTime(0.9, state.audioCtx.currentTime, 0.02);
        }

        if (cur >= endSec) {
          if ($('#dock-loop').checked) {
            dockAudio.currentTime = startSec;
          } else {
            dockAudio.pause();
            stopPlayhead();
            blitWaveform();
            return;
          }
        }
        state.playheadFrac = Math.max(0, Math.min(1, dockAudio.currentTime / dur));
        blitWaveform();
      }
      state.playheadRAF = requestAnimationFrame(tick);
    };
    state.playheadRAF = requestAnimationFrame(tick);
  }

  function stopDock() {
    dockAudio.pause();
    stopPlayhead();
    blitWaveform();
  }

  function playDock() {
    if (!state.activeId) return;
    ensureAudio();
    updateLivePotions();
    const dur = state.activeDuration || (Number.isFinite(dockAudio.duration) ? dockAudio.duration : 0);
    if (dur > 0) {
      dockAudio.currentTime = state.trimStart * dur;
    } else {
      dockAudio.currentTime = 0;
    }
    dockAudio.loop = $('#dock-loop').checked && state.trimStart <= 0.001 && state.trimEnd >= 0.999;
    dockAudio.play().then(() => startPlayhead()).catch(() => {});
  }

  dockAudio.addEventListener('loadedmetadata', () => {
    if (!state.activeDuration && Number.isFinite(dockAudio.duration)) {
      state.activeDuration = dockAudio.duration;
      drawWaveform();
    }
  });
  dockAudio.addEventListener('ended', () => {
    if ($('#dock-loop').checked && state.activeId) {
      playDock();
    } else {
      stopPlayhead();
      blitWaveform();
    }
  });

  function selectSound(item, autoPlay = true, isHover = false) {
    state.activeId = item.id;
    state.trimStart = 0;
    state.trimEnd = 1;
    $('#dock-title').textContent = item.name;
    $('#dock-meta').textContent = `${item.bucketLabel} · ${item.pack} · ${item.ext.toUpperCase()} · ${(item.size / 1024 / 1024).toFixed(2)} MB`;
    renderDockTags(item);
    $('#dock-tag-add').classList.toggle('hidden', state.readOnly);
    setHoverBar(`♪ ${item.bucketLabel} — ${item.name}`, true);

    // Cancel any previous peaks fetch
    if (state.peaksAbort) {
      state.peaksAbort.abort();
      state.peaksAbort = null;
    }

    // Stream audio immediately (no full download/decode!)
    ensureAudio();
    updateLivePotions();
    dockAudio.pause();
    const targetSrc = `/api/audio/${item.id}`;
    if (!dockAudio.src.endsWith(targetSrc)) {
      dockAudio.src = targetSrc;
    }
    dockAudio.currentTime = 0;
    if (autoPlay) {
      dockAudio.play().then(() => startPlayhead()).catch(() => {});
    }

    // Skip peaks fetch during rapid Garden hovers; fetch immediately on clicks
    if (!isHover) {
      state.activePeaks = null;
      state.activeDuration = 0;
      drawWaveform();
      const ac = new AbortController();
      state.peaksAbort = ac;
      fetchPeaks(item.id, ac.signal).then((data) => {
        if (state.activeId !== item.id) return;
        state.activePeaks = data.peaks;
        if (data.duration) state.activeDuration = data.duration;
        drawWaveform();
      }).catch(() => {});
    }

    $$('.sound-row.selected').forEach((r) => r.classList.remove('selected'));
    const selRow = document.querySelector(`.sound-row[data-id="${item.id}"]`);
    if (selRow) selRow.classList.add('selected');
  }

  function renderDockTags(item) {
    const wrap = $('#dock-tags');
    wrap.innerHTML = '';
    item.autoTags.forEach((t) => {
      const s = document.createElement('span');
      s.className = 'mini-tag';
      s.textContent = t;
      wrap.appendChild(s);
    });
    item.customTags.forEach((t) => {
      const s = document.createElement('span');
      s.className = 'mini-tag custom';
      if (state.readOnly) {
        s.textContent = t;
      } else {
        s.textContent = `${t} ×`;
        s.style.cursor = 'pointer';
        s.title = 'Remove custom tag';
        s.onclick = () => updateCustomTags(item.id, item.customTags.filter((x) => x !== t));
      }
      wrap.appendChild(s);
    });
  }

  async function updateCustomTags(id, tags) {
    const res = await fetch('/api/tags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, tags }),
    });
    if (!res.ok) return toast('Failed saving tag');
    const item = state.catalog.items.find((x) => x.id === id);
    if (item) {
      item.customTags = tags;
      item._search = `${item.name} ${item.pack} ${item.bucketLabel} ${item.autoTags.join(' ')} ${tags.join(' ')}`.toLowerCase();
      if (state.activeId === id) renderDockTags(item);
    }
    state.libDirty = true;
    if ($('#view-library').classList.contains('active')) renderLibrary();
    toast('Tags updated');
  }

  // ---- GARDEN (Interactive Procedural Canvas Tree) ----
  const GARDEN_BASE_W = 1100;
  const GARDEN_BASE_H = 480;
  const GARDEN_NODE_COORDS = [
    [165, 305], [278, 198], [405, 118], [550, 78], [695, 118], [822, 198], [935, 305],
    [255, 384], [412, 302], [688, 302], [845, 384],
  ];
  const reducedMotionQuery = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
  const garden = {
    cam: { x: 550, y: 245, zoom: 1 },
    target: { x: 550, y: 245, zoom: 1 },
    nodes: [],
    fruits: [],          // { bucketId, pack, count, items, cx, cy, tx, ty, r, color, grow }
    leaves: [],          // { bx, by, ang, size, color, phase, speed }
    ripples: [],         // { x, y, r, maxR, alpha, color }
    expandedBucketId: null,
    hoveredNode: null,
    hoveredFruit: null,
    isPanning: false,
    panMoved: false,
    panStart: { x: 0, y: 0, camX: 550, camY: 245 },
    raf: null,
    lastTime: 0,
    hoverTimer: null,
    hoverFadeTimer: null,
    hoverPoolKey: null,
    canvasBound: false,
  };

  function getBucketTopPacks(bucketId, maxPacks = 8) {
    const map = new Map();
    state.catalog.items.forEach((it) => {
      if (it.bucket !== bucketId) return;
      const pk = it.pack || 'General';
      if (!map.has(pk)) map.set(pk, []);
      map.get(pk).push(it);
    });
    return Array.from(map.entries())
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, maxPacks)
      .map(([pack, items]) => ({ pack, items, count: items.length }));
  }

  function buildGardenTreeData() {
    garden.nodes = state.catalog.buckets.map((b, idx) => {
      const [x, y] = GARDEN_NODE_COORDS[idx % GARDEN_NODE_COORDS.length];
      const color = BUCKET_COLORS[idx % BUCKET_COLORS.length];
      const r = Math.max(28, Math.min(44, 24 + Math.sqrt(b.count) * 0.65));
      const branchStartY = y > 290 ? 350 : (y > 180 ? 255 : 175);
      const ctrlX = (550 + x) / 2;
      const ctrlY = Math.min(branchStartY, y) + 22;
      return { id: b.id, label: b.label, count: b.count, x, y, r, color, branchStartY, ctrlX, ctrlY };
    });

    // Deterministic gently swaying leaves along branches
    garden.leaves = [];
    garden.nodes.forEach((n, idx) => {
      for (let i = 1; i <= 4; i++) {
        const t = 0.22 + i * 0.16;
        const omt = 1 - t;
        const bx = omt * omt * 550 + 2 * omt * t * n.ctrlX + t * t * n.x;
        const by = omt * omt * n.branchStartY + 2 * omt * t * n.ctrlY + t * t * n.y;
        const side = (i + idx) % 2 === 0 ? 1 : -1;
        garden.leaves.push({
          bx, by,
          ang: Math.atan2(n.y - n.branchStartY, n.x - 550) + side * (0.7 + (i % 3) * 0.22),
          size: 7 + ((idx * 3 + i * 5) % 6),
          color: n.color,
          phase: (idx * 1.1 + i * 0.7),
          speed: 0.9 + ((idx + i) % 4) * 0.18,
        });
      }
    });
  }

  function expandGardenBucket(node) {
    if (!node) {
      foldGardenCluster();
      return;
    }
    if (garden.expandedBucketId === node.id) {
      // Second click on expanded bucket opens the whole bucket
      openGardenDrawer(node.label, state.catalog.items.filter((it) => it.bucket === node.id));
      return;
    }
    garden.expandedBucketId = node.id;
    const packs = getBucketTopPacks(node.id, 8);
    const orbitBase = node.r + 56;
    const rawFruits = packs.map((p, i) => {
      const ang = (Math.PI * 2 * i) / Math.max(1, packs.length) - Math.PI / 2;
      const r = Math.max(18, Math.min(28, 15 + Math.sqrt(p.count) * 1.1));
      return {
        bucketId: node.id,
        bucketLabel: node.label,
        pack: p.pack,
        count: p.count,
        items: p.items,
        r,
        color: node.color,
        x: node.x,
        y: node.y,
        tx: node.x + Math.cos(ang) * (orbitBase + (i % 2) * 14),
        ty: node.y + Math.sin(ang) * (orbitBase + (i % 2) * 10),
        grow: 0,
      };
    });

    // Iterative circle repulsion so fruits never overlap each other or the parent bucket
    for (let iter = 0; iter < 36; iter++) {
      for (let i = 0; i < rawFruits.length; i++) {
        const a = rawFruits[i];
        // Push away from parent bucket center
        const pdx = a.tx - node.x;
        const pdy = a.ty - node.y;
        const pd = Math.hypot(pdx, pdy) || 0.001;
        const minPD = node.r + a.r + 16;
        if (pd < minPD) {
          const push = (minPD - pd) * 0.5;
          a.tx += (pdx / pd) * push;
          a.ty += (pdy / pd) * push;
        }
        // Push away from sibling fruits
        for (let j = i + 1; j < rawFruits.length; j++) {
          const b = rawFruits[j];
          const dx = b.tx - a.tx;
          const dy = b.ty - a.ty;
          const d = Math.hypot(dx, dy) || 0.001;
          const minD = a.r + b.r + 10;
          if (d < minD) {
            const push = (minD - d) * 0.5;
            const nx = dx / d;
            const ny = dy / d;
            a.tx -= nx * push;
            a.ty -= ny * push;
            b.tx += nx * push;
            b.ty += ny * push;
          }
        }
      }
    }

    garden.fruits = rawFruits;
    garden.target = {
      x: node.x,
      y: node.y,
      zoom: 1.48,
    };
    spawnGardenRipple(node.x, node.y, node.color, node.r + 48);
    setHoverBar(`${node.label} — ${packs.length} pack clusters expanded (click bucket again for all, or click empty space to fold)`, true);
  }

  function foldGardenCluster(resetCam = true) {
    garden.expandedBucketId = null;
    garden.fruits = [];
    if (resetCam) {
      garden.target = { x: 550, y: 245, zoom: 1 };
    }
  }

  function resetGardenOverview() {
    foldGardenCluster(true);
    setHoverBar('Overview — click a glowing bucket node to expand its pack clusters', true);
  }

  function spawnGardenRipple(x, y, color, maxR = 68) {
    if (garden.ripples.length > 18) garden.ripples.shift();
    garden.ripples.push({ x, y, r: 10, maxR, alpha: 0.78, color });
  }

  function gardenScreenToWorld(canvas, sx, sy) {
    const rect = canvas.getBoundingClientRect();
    const cx = rect.width * 0.5;
    const cy = rect.height * 0.5;
    const fitScale = Math.min(rect.width / GARDEN_BASE_W, rect.height / GARDEN_BASE_H);
    const s = fitScale * garden.cam.zoom;
    return {
      x: (sx - cx) / s + garden.cam.x,
      y: (sy - cy) / s + garden.cam.y,
    };
  }

  function bindGardenCanvasEvents(canvas) {
    if (garden.canvasBound) return;
    garden.canvasBound = true;

    const hitTest = (wx, wy) => {
      for (let i = garden.fruits.length - 1; i >= 0; i--) {
        const f = garden.fruits[i];
        if (Math.hypot(wx - f.x, wy - f.y) <= f.r + 4) return { type: 'fruit', obj: f };
      }
      for (let i = garden.nodes.length - 1; i >= 0; i--) {
        const n = garden.nodes[i];
        if (Math.hypot(wx - n.x, wy - n.y) <= n.r + 4) return { type: 'node', obj: n };
      }
      return null;
    };

    canvas.addEventListener('pointerdown', (e) => {
      const rect = canvas.getBoundingClientRect();
      garden.isPanning = true;
      garden.panMoved = false;
      garden.panStart = {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        camX: garden.target.x,
        camY: garden.target.y,
      };
      canvas.classList.add('dragging');
      canvas.setPointerCapture(e.pointerId);
    });

    canvas.addEventListener('pointermove', (e) => {
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      if (garden.isPanning) {
        const dx = sx - garden.panStart.x;
        const dy = sy - garden.panStart.y;
        if (Math.hypot(dx, dy) > 4) garden.panMoved = true;
        const fitScale = Math.min(rect.width / GARDEN_BASE_W, rect.height / GARDEN_BASE_H);
        const s = fitScale * garden.cam.zoom;
        garden.target.x = garden.panStart.camX - dx / s;
        garden.target.y = garden.panStart.camY - dy / s;
        return;
      }

      const w = gardenScreenToWorld(canvas, sx, sy);
      const hit = hitTest(w.x, w.y);
      const prevKey = garden.hoveredFruit ? `f:${garden.hoveredFruit.pack}` : (garden.hoveredNode ? `n:${garden.hoveredNode.id}` : null);
      garden.hoveredNode = hit && hit.type === 'node' ? hit.obj : null;
      garden.hoveredFruit = hit && hit.type === 'fruit' ? hit.obj : null;
      canvas.classList.toggle('hovering', !!hit);

      const newKey = garden.hoveredFruit ? `f:${garden.hoveredFruit.pack}` : (garden.hoveredNode ? `n:${garden.hoveredNode.id}` : null);
      if (newKey !== prevKey) {
        if (garden.hoveredFruit) {
          spawnGardenRipple(garden.hoveredFruit.x, garden.hoveredFruit.y, garden.hoveredFruit.color, garden.hoveredFruit.r + 30);
          setHoverBar(`${garden.hoveredFruit.bucketLabel} / ${garden.hoveredFruit.pack} (${garden.hoveredFruit.count} sounds)`, true);
        } else if (garden.hoveredNode) {
          spawnGardenRipple(garden.hoveredNode.x, garden.hoveredNode.y, garden.hoveredNode.color, garden.hoveredNode.r + 42);
          setHoverBar(`${garden.hoveredNode.label} (${garden.hoveredNode.count} sounds)`, true);
        } else {
          setHoverBar('Click a bucket to expand packs · Drag to pan · Scroll to zoom', true);
        }
      }
    });

    canvas.addEventListener('pointerup', (e) => {
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const wasDrag = garden.panMoved;
      garden.isPanning = false;
      canvas.classList.remove('dragging');
      if (wasDrag) return;
      const w = gardenScreenToWorld(canvas, sx, sy);
      const hit = hitTest(w.x, w.y);
      if (!hit) {
        foldGardenCluster(true);
      } else if (hit.type === 'fruit') {
        openGardenDrawer(`${hit.obj.bucketLabel} — ${hit.obj.pack}`, hit.obj.items);
      } else if (hit.type === 'node') {
        expandGardenBucket(hit.obj);
      }
    });

    canvas.addEventListener('pointerleave', () => {
      garden.isPanning = false;
      garden.hoveredNode = null;
      garden.hoveredFruit = null;
      canvas.classList.remove('dragging', 'hovering');
      setHoverBar('Click a bucket to expand packs · Drag to pan · Scroll to zoom', true);
    });

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      garden.target.zoom = Math.max(0.65, Math.min(2.8, garden.target.zoom * factor));
    }, { passive: false });

    canvas.addEventListener('dblclick', () => resetGardenOverview());
  }

  function startGardenLoop() {
    if (garden.raf) return;
    const step = (now) => {
      garden.raf = requestAnimationFrame(step);
      const dt = Math.min(0.05, (now - (garden.lastTime || now)) / 1000);
      garden.lastTime = now;
      if (state.gardenMode !== 'buckets' || !$('#view-garden').classList.contains('active')) return;
      drawGardenCanvas(now / 1000, dt);
    };
    garden.raf = requestAnimationFrame(step);
  }

  function drawGardenCanvas(tSec, dt) {
    const canvas = $('#garden-canvas');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(rect.width * dpr);
    const ph = Math.round(rect.height * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    const reduce = reducedMotionQuery && reducedMotionQuery.matches;
    const ease = reduce ? 1 : Math.min(1, dt * 6.5);
    garden.cam.x += (garden.target.x - garden.cam.x) * ease;
    garden.cam.y += (garden.target.y - garden.cam.y) * ease;
    garden.cam.zoom += (garden.target.zoom - garden.cam.zoom) * ease;

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const cs = getComputedStyle(document.documentElement);
    const textColor = cs.getPropertyValue('--text').trim() || '#eaf2fb';
    const mutedColor = cs.getPropertyValue('--muted').trim() || '#8ea3b8';
    const accentColor = cs.getPropertyValue('--accent').trim() || '#38bdf8';
    const cardColor = cs.getPropertyValue('--card').trim() || '#16202c';

    const fitScale = Math.min(rect.width / GARDEN_BASE_W, rect.height / GARDEN_BASE_H);
    const scale = fitScale * garden.cam.zoom;

    ctx.save();
    ctx.translate(rect.width * 0.5, rect.height * 0.5);
    ctx.scale(scale, scale);
    ctx.translate(-garden.cam.x, -garden.cam.y);

    // Ambient canopy glow
    const glow = ctx.createRadialGradient(550, 235, 30, 550, 235, 440);
    glow.addColorStop(0, `${accentColor}26`);
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.ellipse(550, 235, 440, 195, 0, 0, Math.PI * 2);
    ctx.fill();

    // Ground shadow
    ctx.fillStyle = 'rgba(0,0,0,0.3)';
    ctx.beginPath();
    ctx.ellipse(550, 456, 150, 14, 0, 0, Math.PI * 2);
    ctx.fill();

    // Procedural Bezier roots
    ctx.strokeStyle = 'rgba(148,163,184,0.36)';
    ctx.lineCap = 'round';
    ctx.lineWidth = 7;
    [
      [548, 426, 515, 446, 466, 457],
      [552, 426, 585, 446, 636, 457],
      [550, 432, 535, 452, 510, 463],
      [550, 432, 568, 452, 592, 463],
    ].forEach(([x0, y0, cx, cy, x1, y1]) => {
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.quadraticCurveTo(cx, cy, x1, y1);
      ctx.stroke();
    });

    // Procedural Bezier trunk
    const trunkSway = reduce ? 0 : Math.sin(tSec * 0.7) * 2.2;
    ctx.fillStyle = 'rgba(148,163,184,0.32)';
    ctx.strokeStyle = 'rgba(148,163,184,0.46)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(524, 448);
    ctx.quadraticCurveTo(540 + trunkSway * 0.4, 340, 543 + trunkSway, 152);
    ctx.lineTo(557 + trunkSway, 152);
    ctx.quadraticCurveTo(560 + trunkSway * 0.4, 340, 576, 448);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Curved category branches
    garden.nodes.forEach((n) => {
      const dim = garden.expandedBucketId && garden.expandedBucketId !== n.id;
      ctx.save();
      ctx.globalAlpha = dim ? 0.25 : 0.62;
      ctx.strokeStyle = n.color;
      ctx.lineWidth = 3.6;
      ctx.beginPath();
      ctx.moveTo(550 + trunkSway * 0.5, n.branchStartY);
      ctx.quadraticCurveTo(n.ctrlX, n.ctrlY, n.x, n.y);
      ctx.stroke();
      ctx.restore();
    });

    // Gently swaying leaves
    garden.leaves.forEach((lf) => {
      const sway = reduce ? 0 : Math.sin(tSec * lf.speed + lf.phase) * 0.16;
      ctx.save();
      ctx.translate(lf.bx, lf.by);
      ctx.rotate(lf.ang + sway);
      ctx.globalAlpha = garden.expandedBucketId ? 0.26 : 0.42;
      ctx.fillStyle = lf.color;
      ctx.beginPath();
      ctx.ellipse(lf.size * 0.6, 0, lf.size, lf.size * 0.42, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    });

    // Hover ripple rings
    for (let i = garden.ripples.length - 1; i >= 0; i--) {
      const rp = garden.ripples[i];
      rp.r += dt * 76;
      rp.alpha -= dt * 0.95;
      if (rp.alpha <= 0 || rp.r >= rp.maxR) {
        garden.ripples.splice(i, 1);
        continue;
      }
      ctx.save();
      ctx.globalAlpha = Math.max(0, rp.alpha);
      ctx.strokeStyle = rp.color;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Expanded fruit stems & fruit nodes
    const expandedNode = garden.nodes.find((n) => n.id === garden.expandedBucketId);
    if (expandedNode) {
      garden.fruits.forEach((f) => {
        f.grow = reduce ? 1 : Math.min(1, f.grow + dt * 5.2);
        const gEase = 1 - Math.pow(1 - f.grow, 3);
        f.x = expandedNode.x + (f.tx - expandedNode.x) * gEase;
        f.y = expandedNode.y + (f.ty - expandedNode.y) * gEase;

        ctx.strokeStyle = f.color;
        ctx.globalAlpha = 0.52 * gEase;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(expandedNode.x, expandedNode.y);
        ctx.lineTo(f.x, f.y);
        ctx.stroke();
        ctx.globalAlpha = 1;
      });
    }

    // Draw Bucket nodes
    garden.nodes.forEach((n) => {
      const isHov = garden.hoveredNode && garden.hoveredNode.id === n.id;
      const isExp = garden.expandedBucketId === n.id;
      const dim = garden.expandedBucketId && !isExp;
      const bob = reduce ? 0 : Math.sin(tSec * 1.4 + n.x * 0.02) * 1.8;
      const rr = n.r * (isHov ? 1.09 : (isExp ? 1.05 : 1));
      ctx.save();
      ctx.globalAlpha = dim ? 0.34 : 1;

      // Halo
      ctx.fillStyle = n.color;
      ctx.globalAlpha = (dim ? 0.05 : (isHov || isExp ? 0.24 : 0.12));
      ctx.beginPath();
      ctx.arc(n.x, n.y + bob, rr + 8, 0, Math.PI * 2);
      ctx.fill();

      // Core circle
      ctx.globalAlpha = dim ? 0.38 : 0.94;
      ctx.fillStyle = cardColor;
      ctx.strokeStyle = n.color;
      ctx.lineWidth = isExp ? 4 : (isHov ? 3.5 : 2.8);
      ctx.beginPath();
      ctx.arc(n.x, n.y + bob, rr, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Label
      ctx.globalAlpha = dim ? 0.45 : 1;
      ctx.fillStyle = textColor;
      ctx.font = '700 11.5px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(n.label.replace('&', '/'), n.x, n.y + bob - 5);
      ctx.fillStyle = mutedColor;
      ctx.font = '500 9.8px system-ui, -apple-system, sans-serif';
      ctx.fillText(`${n.count} sounds`, n.x, n.y + bob + 11);
      ctx.restore();
    });

    // Draw Fruit pack nodes on top
    if (expandedNode) {
      garden.fruits.forEach((f) => {
        const isHov = garden.hoveredFruit === f;
        const rr = f.r * (isHov ? 1.14 : 1) * (0.4 + 0.6 * f.grow);
        ctx.save();
        ctx.globalAlpha = Math.max(0.1, f.grow);
        ctx.fillStyle = cardColor;
        ctx.strokeStyle = f.color;
        ctx.lineWidth = isHov ? 3 : 2;
        ctx.beginPath();
        ctx.arc(f.x, f.y, rr, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        const shortName = f.pack.length > 10 ? `${f.pack.slice(0, 9)}…` : f.pack;
        ctx.fillStyle = textColor;
        ctx.font = '700 9.2px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(shortName, f.x, f.y - 4);
        ctx.fillStyle = mutedColor;
        ctx.font = '500 8.5px ui-monospace, monospace';
        ctx.fillText(`${f.count}`, f.x, f.y + 8);
        ctx.restore();
      });
    }

    ctx.restore();
  }

  function renderGarden() {
    const canvas = $('#garden-canvas');
    const cloud = $('#garden-tag-cloud');
    const plain = $('#garden-plain-list');

    if (canvas) canvas.classList.add('hidden');
    cloud.classList.add('hidden');
    plain.classList.add('hidden');

    if (state.gardenMode === 'tags') {
      cloud.classList.remove('hidden');
      cloud.innerHTML = '';
      const frag = document.createDocumentFragment();
      state.catalog.topTags.forEach(({ tag, count }) => {
        const btn = document.createElement('button');
        btn.className = 'tag-chip';
        btn.innerHTML = `${tag}<span>${count}</span>`;
        btn.onclick = () => openGardenDrawer(`Tag: ${tag}`, state.catalog.items.filter((it) =>
          it.autoTags.includes(tag) || it.customTags.includes(tag)));
        frag.appendChild(btn);
      });
      cloud.appendChild(frag);
      return;
    }

    if (state.gardenMode === 'list') {
      plain.classList.remove('hidden');
      plain.innerHTML = '';
      const frag = document.createDocumentFragment();
      state.catalog.buckets.forEach((b, idx) => {
        const color = BUCKET_COLORS[idx % BUCKET_COLORS.length];
        const card = document.createElement('div');
        card.className = 'plain-bucket-card';
        card.innerHTML = `
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <span class="plain-bucket-dot" style="background:${color};"></span>
            <span class="plain-bucket-name">${b.label}</span>
          </div>
          <span class="plain-bucket-count">${b.count}</span>
        `;
        card.onclick = () => openGardenDrawer(b.label, state.catalog.items.filter((it) => it.bucket === b.id));
        frag.appendChild(card);
      });
      plain.appendChild(frag);
      return;
    }

    if (canvas) {
      canvas.classList.remove('hidden');
      buildGardenTreeData();
      bindGardenCanvasEvents(canvas);
      startGardenLoop();
    }
  }

  function openGardenDrawer(title, items) {
    $('#garden-drawer').classList.remove('hidden');
    $('#garden-drawer-title').textContent = title;
    $('#garden-drawer-meta').textContent = `${items.length} sounds (showing first 80)`;
    renderSoundRows($('#garden-drawer-list'), items.slice(0, 80));
  }

  // ---- LIBRARY ----
  function getFilteredItems() {
    const q = $('#global-search').value.trim().toLowerCase();
    const parts = q ? q.split(/\s+/) : null;
    const bucket = $('#filter-bucket').value;
    const ext = $('#filter-ext').value;
    return state.catalog.items.filter((it) => {
      if (bucket && it.bucket !== bucket) return false;
      if (ext && it.ext !== ext) return false;
      if (parts && !parts.every((p) => it._search.includes(p))) return false;
      return true;
    });
  }

  function renderSoundRows(container, items) {
    container.innerHTML = '';
    const frag = document.createDocumentFragment();
    items.forEach((it) => {
      const row = document.createElement('div');
      row.className = 'sound-row' + (it.id === state.activeId ? ' selected' : '');
      row.dataset.id = it.id;

      const playBtn = document.createElement('button');
      playBtn.className = 'btn tiny';
      playBtn.textContent = '▶';
      playBtn.onclick = (e) => { e.stopPropagation(); selectSound(it, true, false); };

      const info = document.createElement('div');
      info.style.minWidth = '0';
      const title = document.createElement('div');
      title.className = 'sound-title';
      title.textContent = it.name;
      const meta = document.createElement('div');
      meta.className = 'sound-meta';
      meta.textContent = `${it.bucketLabel} · ${it.pack} · ${it.ext.toUpperCase()}`;
      it.customTags.forEach((t) => {
        const tag = document.createElement('span');
        tag.className = 'mini-tag custom';
        tag.textContent = t;
        meta.appendChild(tag);
      });
      info.appendChild(title);
      info.appendChild(meta);

      const forgeBtn = document.createElement('button');
      forgeBtn.className = 'btn tiny';
      forgeBtn.textContent = '+ Forge';
      forgeBtn.onclick = (e) => { e.stopPropagation(); addToForge(it); };

      row.appendChild(playBtn);
      row.appendChild(info);
      row.appendChild(forgeBtn);
      row.onclick = () => selectSound(it, true, false);
      frag.appendChild(row);
    });
    container.appendChild(frag);
  }

  function renderLibrary() {
    const items = getFilteredItems();
    $('#library-stats').textContent = `${items.length.toLocaleString()} matching of ${state.catalog.total.toLocaleString()} sounds`;
    renderSoundRows($('#library-list'), items.slice(0, state.libLimit));
    $('#lib-load-more').classList.toggle('hidden', items.length <= state.libLimit);
    state.libDirty = false;
  }

  function renderFolders() {
    const ul = $('#folders-list');
    ul.innerHTML = '';
    state.catalog.folders.forEach((f) => {
      const li = document.createElement('li');
      li.innerHTML = `<span>${f}</span>`;
      const rm = document.createElement('button');
      rm.className = 'btn tiny';
      rm.textContent = 'Remove';
      rm.onclick = () => manageFolder('remove', f);
      li.appendChild(rm);
      ul.appendChild(li);
    });
  }

  async function manageFolder(action, folder) {
    const res = await fetch('/api/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, folder }),
    });
    const data = await res.json();
    if (!res.ok) return toast(data.error || 'Folder error');
    applyCatalog(data);
    toast(action === 'add' ? 'Folder added & indexed' : 'Folder removed');
  }

  // ---- FORGE (Interactive 6-Lane Timeline + Per-Clip Potion Stacks) ----
  const FORGE_LANE_COUNT = 6;
  const FORGE_LANE_H = 66;
  const FORGE_MIN_DUR = 6.0;
  const FORGE_MAX_HISTORY = 40;

  const forgeUI = {
    bound: false,
    drag: null,          // { mode: 'move'|'trimL'|'trimR'|'stretchL'|'stretchR'|'fadeIn'|'fadeOut', clip, startX, startY, origOffset, origTrimStart, origTrimEnd, origPitch, origLane, origFadeIn, origFadeOut, moved }
    rulerDrag: null,     // { startSec, curSec, moved }
    hoverClipUid: null,
    hoverZone: null,
    knifeHover: null,    // { x, y, time, clip }
    badgeRects: [],      // [{ uid, x, y, w, h }]
    dropletRAF: null,
  };

  function getClipEffDur(clip) {
    return clip.duration > 0 ? clip.duration : 1.5;
  }

  function getClipPlayDur(clip, tapeRate = 1) {
    const raw = Math.max(0.03, (clip.trimEnd - clip.trimStart) * getClipEffDur(clip));
    return raw / Math.max(0.25, clip.pitch * tapeRate);
  }

  function getForgeTotalDur() {
    let maxT = FORGE_MIN_DUR;
    state.forgeClips.forEach((c) => {
      const end = c.offset + getClipPlayDur(c, 1);
      if (end + 1.0 > maxT) maxT = end + 1.0;
    });
    if (state.forgeRange && state.forgeRange.end + 0.5 > maxT) {
      maxT = state.forgeRange.end + 0.5;
    }
    return Math.ceil(maxT);
  }

  function getForgePxPerSec(canvasWidthCss) {
    const totalDur = getForgeTotalDur();
    return Math.max(40, canvasWidthCss / totalDur);
  }

  function snapshotForgeClips() {
    return state.forgeClips.map((c) => ({
      uid: c.uid,
      id: c.id,
      name: c.name,
      bucketLabel: c.bucketLabel,
      laneIndex: c.laneIndex,
      offset: c.offset,
      trimStart: c.trimStart,
      trimEnd: c.trimEnd,
      gain: c.gain,
      pan: c.pan,
      pitch: c.pitch,
      fadeIn: c.fadeIn,
      fadeOut: c.fadeOut,
      reversed: c.reversed,
      duration: c.duration,
      fx: Array.isArray(c.fx) ? c.fx.map((f) => ({ ...f })) : [],
      _buf: c.buffer || null,
      _peaks: c.peaks || null,
    }));
  }

  function restoreForgeSnapshot(snap) {
    state.forgeClips = snap.map((s) => ({
      uid: s.uid,
      id: s.id,
      name: s.name,
      bucketLabel: s.bucketLabel,
      laneIndex: s.laneIndex,
      offset: s.offset,
      trimStart: s.trimStart,
      trimEnd: s.trimEnd,
      gain: s.gain,
      pan: s.pan,
      pitch: s.pitch,
      fadeIn: s.fadeIn,
      fadeOut: s.fadeOut,
      reversed: s.reversed,
      duration: s.duration,
      fx: Array.isArray(s.fx) ? s.fx.map((f) => ({ ...f })) : [],
      buffer: s._buf,
      peaks: s._peaks,
    }));
    if (state.forgeSelectedUid && !state.forgeClips.find((c) => c.uid === state.forgeSelectedUid)) {
      state.forgeSelectedUid = state.forgeClips.length ? state.forgeClips[0].uid : null;
    }
    syncForgeCount();
    renderForge();
  }

  function pushForgeHistory() {
    state.forgeHistory.push(snapshotForgeClips());
    if (state.forgeHistory.length > FORGE_MAX_HISTORY) state.forgeHistory.shift();
    state.forgeRedo = [];
    updateUndoRedoBtns();
  }

  function undoForge() {
    if (!state.forgeHistory.length) return;
    state.forgeRedo.push(snapshotForgeClips());
    restoreForgeSnapshot(state.forgeHistory.pop());
    updateUndoRedoBtns();
    toast('Undo');
  }

  function redoForge() {
    if (!state.forgeRedo.length) return;
    state.forgeHistory.push(snapshotForgeClips());
    restoreForgeSnapshot(state.forgeRedo.pop());
    updateUndoRedoBtns();
    toast('Redo');
  }

  function updateUndoRedoBtns() {
    const u = $('#forge-undo-btn');
    const r = $('#forge-redo-btn');
    if (u) u.disabled = state.forgeHistory.length === 0;
    if (r) r.disabled = state.forgeRedo.length === 0;
  }

  function syncForgeCount() {
    const el = $('#forge-count');
    if (el) el.textContent = state.forgeClips.length;
  }

  function getSelectedClip() {
    return state.forgeClips.find((c) => c.uid === state.forgeSelectedUid) || null;
  }

  function addToForge(item, customBuffer = null) {
    pushForgeHistory();
    // Pick the first empty lane, or round-robin
    const usedCounts = new Array(FORGE_LANE_COUNT).fill(0);
    state.forgeClips.forEach((c) => { usedCounts[c.laneIndex] = (usedCounts[c.laneIndex] || 0) + 1; });
    let laneIndex = usedCounts.findIndex((cnt) => cnt === 0);
    if (laneIndex === -1) laneIndex = state.forgeClips.length % FORGE_LANE_COUNT;

    // Slight stagger if lane already has clips
    let offset = 0;
    const onLane = state.forgeClips.filter((c) => c.laneIndex === laneIndex);
    if (onLane.length) {
      offset = Math.max(...onLane.map((c) => c.offset + getClipPlayDur(c, 1)));
      offset = +Math.min(12, offset + 0.1).toFixed(2);
    }

    const clip = {
      uid: `c${state.forgeNextUid++}`,
      id: item.id,
      name: item.name,
      bucketLabel: item.bucketLabel || 'Generated',
      laneIndex,
      buffer: customBuffer,
      peaks: customBuffer ? extractPeaksFromBuffer(customBuffer, 200) : null,
      duration: customBuffer ? customBuffer.duration : 0,
      gain: 0.85,
      pan: 0,
      offset,
      pitch: 1,
      trimStart: 0,
      trimEnd: 1,
      fadeIn: 0,
      fadeOut: 0,
      reversed: false,
      fx: [],
    };
    state.forgeClips.push(clip);
    state.forgeSelectedUid = clip.uid;
    syncForgeCount();
    renderForge();
    if (!clip.peaks) {
      fetchPeaks(clip.id).then((d) => {
        clip.peaks = d.peaks;
        clip.duration = d.duration || 1.5;
        drawForgeTimeline();
        updateClipBar();
      }).catch(() => {});
    }
    toast(`Added "${item.name}" to Forge Lane ${laneIndex + 1}`);
  }

  function extractPeaksFromBuffer(buf, bins = 200) {
    const data = buf.getChannelData(0);
    const step = Math.max(1, Math.floor(data.length / bins));
    const out = [];
    for (let i = 0; i < bins; i++) {
      let mx = 0;
      const base = i * step;
      for (let j = 0; j < step; j += 8) {
        const v = Math.abs(data[base + j] || 0);
        if (v > mx) mx = v;
      }
      out.push(mx);
    }
    return out;
  }

  async function getClipBuffer(clip) {
    if (clip.buffer) return clip.buffer;
    return fetchBuffer(clip.id);
  }

  function computeSameLaneOverlaps(clips, tapeRatesMap = null) {
    const byLane = Array.from({ length: FORGE_LANE_COUNT }, () => []);
    clips.forEach((c) => {
      if (byLane[c.laneIndex]) byLane[c.laneIndex].push(c);
    });
    const overlaps = [];
    const clipXfade = new Map(); // uid -> { inDur, outDur }
    clips.forEach((c) => clipXfade.set(c.uid, { inDur: 0, outDur: 0 }));

    byLane.forEach((laneClips) => {
      laneClips.sort((a, b) => a.offset - b.offset);
      for (let i = 0; i < laneClips.length - 1; i++) {
        const a = laneClips[i];
        const b = laneClips[i + 1];
        const aRate = tapeRatesMap ? (tapeRatesMap.get(a.uid) || 1) : 1;
        const bRate = tapeRatesMap ? (tapeRatesMap.get(b.uid) || 1) : 1;
        const aEnd = a.offset + getClipPlayDur(a, aRate);
        const bEnd = b.offset + getClipPlayDur(b, bRate);
        if (aEnd > b.offset + 0.01) {
          const start = b.offset;
          const end = Math.min(aEnd, bEnd);
          const dur = Math.max(0, end - start);
          if (dur > 0.01) {
            overlaps.push({ laneIndex: a.laneIndex, a, b, start, end, dur });
            const ax = clipXfade.get(a.uid);
            const bx = clipXfade.get(b.uid);
            if (ax) ax.outDur = Math.max(ax.outDur, dur);
            if (bx) bx.inDur = Math.max(bx.inDur, dur);
          }
        }
      }
    });
    return { overlaps, clipXfade };
  }

  function getClipSnapTargets(excludeUid) {
    const targets = [0];
    if (state.forgeRange) {
      targets.push(state.forgeRange.start, state.forgeRange.end);
    }
    state.forgeClips.forEach((c) => {
      if (c.uid === excludeUid) return;
      targets.push(c.offset, c.offset + getClipPlayDur(c, 1));
    });
    return targets;
  }

  function snapTime(sec, targets, pxPerSec) {
    if (!$('#forge-autosnap') || !$('#forge-autosnap').checked) return Math.max(0, sec);
    const threshSec = 9 / Math.max(20, pxPerSec);
    let best = sec;
    let bestDist = threshSec;
    for (const t of targets) {
      const d = Math.abs(sec - t);
      if (d < bestDist) {
        bestDist = d;
        best = t;
      }
    }
    return Math.max(0, best);
  }

  function renderForgeLaneHeaders() {
    const wrap = $('#forge-lane-headers');
    if (!wrap) return;
    wrap.innerHTML = '';
    for (let i = 0; i < FORGE_LANE_COUNT; i++) {
      const meta = state.forgeLaneMeta[i];
      const hdr = document.createElement('div');
      hdr.className = 'forge-lane-hdr';
      hdr.innerHTML = `
        <span class="forge-lane-hdr-name">LANE ${i + 1}</span>
        <div class="forge-lane-hdr-btns">
          <button class="${meta.solo ? 'active-solo' : ''}" data-act="solo" title="Solo Lane ${i + 1}">S</button>
          <button class="${meta.muted ? 'active-mute' : ''}" data-act="mute" title="Mute Lane ${i + 1}">M</button>
        </div>
      `;
      hdr.querySelector('[data-act="solo"]').onclick = () => {
        meta.solo = !meta.solo;
        renderForgeLaneHeaders();
        drawForgeTimeline();
      };
      hdr.querySelector('[data-act="mute"]').onclick = () => {
        meta.muted = !meta.muted;
        renderForgeLaneHeaders();
        drawForgeTimeline();
      };
      wrap.appendChild(hdr);
    }
  }

  function updateClipBar() {
    const bar = $('#forge-clip-bar');
    if (!bar) return;
    const c = getSelectedClip();
    if (!c) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    $('#clip-bar-name').textContent = c.name;
    $('#clip-bar-meta').textContent = `L${c.laneIndex + 1} · ${c.offset.toFixed(2)}s · ${getClipPlayDur(c, 1).toFixed(2)}s`;
    $('#clip-vol').value = c.gain;
    $('#clip-vol-val').textContent = `${Math.round(c.gain * 100)}%`;
    $('#clip-pan').value = c.pan;
    $('#clip-pan-val').textContent = Math.abs(c.pan) < 0.04 ? 'C' : (c.pan < 0 ? `L${Math.round(-c.pan * 100)}` : `R${Math.round(c.pan * 100)}`);
    $('#clip-pitch').value = c.pitch;
    $('#clip-pitch-val').textContent = `${c.pitch.toFixed(2)}×`;
    $('#clip-reverse-btn').classList.toggle('active', !!c.reversed);
    const fxCount = (c.fx || []).filter((f) => f.on && f.mix > 0.01).length;
    $('#clip-fx-btn').textContent = fxCount ? `⚗ Mix (${fxCount})` : '⚗ Mix';
  }

  function getPotionDef(id) {
    return POTION_DEFS.find((p) => p.id === id) || POTION_DEFS[0];
  }

  function drawForgeRuler() {
    const canvas = $('#forge-ruler-canvas');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(rect.width * dpr);
    const ph = Math.round(rect.height * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    const cs = getComputedStyle(document.documentElement);
    const accent = cs.getPropertyValue('--accent').trim() || '#38bdf8';
    const muted = cs.getPropertyValue('--muted').trim() || '#8ea3b8';
    const border = cs.getPropertyValue('--border').trim() || '#263547';
    const pps = getForgePxPerSec(w);
    const totalDur = getForgeTotalDur();

    // Selected range highlight
    if (state.forgeRange && state.forgeRange.end > state.forgeRange.start) {
      const rx1 = state.forgeRange.start * pps;
      const rx2 = state.forgeRange.end * pps;
      ctx.fillStyle = `${accent}30`;
      ctx.fillRect(rx1, 0, Math.max(2, rx2 - rx1), h);
      ctx.fillStyle = accent;
      ctx.fillRect(rx1, h - 3, Math.max(2, rx2 - rx1), 3);
    }

    // Time ticks
    ctx.strokeStyle = border;
    ctx.fillStyle = muted;
    ctx.font = '500 10px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'top';
    const step = pps < 55 ? 2 : (pps > 150 ? 0.5 : 1);
    for (let t = 0; t <= totalDur; t += step) {
      const x = t * pps;
      const isMajor = Math.abs(t - Math.round(t)) < 0.01;
      ctx.beginPath();
      ctx.moveTo(x, isMajor ? 0 : h * 0.55);
      ctx.lineTo(x, h);
      ctx.stroke();
      if (isMajor) ctx.fillText(`${t}s`, x + 3, 4);
    }

    // Playhead marker
    const px = state.forgePlayhead * pps;
    ctx.fillStyle = '#facc15';
    ctx.beginPath();
    ctx.moveTo(px - 5, 0);
    ctx.lineTo(px + 5, 0);
    ctx.lineTo(px, 8);
    ctx.closePath();
    ctx.fill();

    const tr = $('#forge-time-readout');
    if (tr) tr.textContent = `${state.forgePlayhead.toFixed(2)}s`;
  }

  function getClipRect(clip, pps) {
    const x = clip.offset * pps;
    const w = Math.max(18, getClipPlayDur(clip, 1) * pps);
    const y = clip.laneIndex * FORGE_LANE_H + 5;
    const h = FORGE_LANE_H - 10;
    return { x, y, w, h };
  }

  function spawnPourDroplets(clip, color) {
    const canvas = $('#forge-timeline-canvas');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const pps = getForgePxPerSec(rect.width || 900);
    const cr = getClipRect(clip, pps);
    for (let i = 0; i < 12; i++) {
      state.forgeDroplets.push({
        x: cr.x + Math.random() * cr.w,
        y: cr.y - 6 - Math.random() * 14,
        vy: 55 + Math.random() * 70,
        r: 2.2 + Math.random() * 2.5,
        color,
        life: 1.0,
        maxY: cr.y + cr.h - 4,
      });
    }
    if (!forgeUI.dropletRAF) {
      let prev = performance.now();
      const tick = (now) => {
        const dt = Math.min(0.05, (now - prev) / 1000);
        prev = now;
        for (let i = state.forgeDroplets.length - 1; i >= 0; i--) {
          const d = state.forgeDroplets[i];
          d.y += d.vy * dt;
          if (d.y >= d.maxY) { d.y = d.maxY; d.life -= dt * 3.0; }
          else d.life -= dt * 0.9;
          if (d.life <= 0) state.forgeDroplets.splice(i, 1);
        }
        drawForgeTimeline();
        if (state.forgeDroplets.length > 0) {
          forgeUI.dropletRAF = requestAnimationFrame(tick);
        } else {
          forgeUI.dropletRAF = null;
        }
      };
      forgeUI.dropletRAF = requestAnimationFrame(tick);
    }
  }

  function drawForgeTimeline() {
    drawForgeRuler();
    const canvas = $('#forge-timeline-canvas');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(rect.width * dpr);
    const ph = Math.round(rect.height * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    const cs = getComputedStyle(document.documentElement);
    const accent = cs.getPropertyValue('--accent').trim() || '#38bdf8';
    const card2 = cs.getPropertyValue('--card-2').trim() || '#1c2836';
    const border = cs.getPropertyValue('--border').trim() || '#263547';
    const text = cs.getPropertyValue('--text').trim() || '#eaf2fb';
    const muted = cs.getPropertyValue('--muted').trim() || '#8ea3b8';

    const pps = getForgePxPerSec(w);
    const totalDur = getForgeTotalDur();
    const anySolo = state.forgeLaneMeta.some((m) => m.solo);

    // Lane backgrounds + separators
    for (let i = 0; i < FORGE_LANE_COUNT; i++) {
      const ly = i * FORGE_LANE_H;
      const laneMuted = state.forgeLaneMeta[i].muted || (anySolo && !state.forgeLaneMeta[i].solo);
      ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.012)' : 'rgba(255,255,255,0.032)';
      ctx.fillRect(0, ly, w, FORGE_LANE_H);
      if (laneMuted) {
        ctx.fillStyle = 'rgba(0,0,0,0.28)';
        ctx.fillRect(0, ly, w, FORGE_LANE_H);
      }
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, ly + FORGE_LANE_H);
      ctx.lineTo(w, ly + FORGE_LANE_H);
      ctx.stroke();
    }

    // Vertical grid lines
    ctx.strokeStyle = 'rgba(148,163,184,0.12)';
    ctx.lineWidth = 1;
    const step = pps < 55 ? 2 : 1;
    for (let t = 0; t <= totalDur; t += step) {
      const gx = t * pps;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
    }

    // Range selection shading
    if (state.forgeRange && state.forgeRange.end > state.forgeRange.start) {
      const rx1 = state.forgeRange.start * pps;
      const rx2 = state.forgeRange.end * pps;
      ctx.fillStyle = `${accent}14`;
      ctx.fillRect(rx1, 0, Math.max(2, rx2 - rx1), h);
    }

    // Empty hint
    if (!state.forgeClips.length) {
      ctx.fillStyle = muted;
      ctx.font = '500 13px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Click "+ Forge" on any sound in Garden or Library (or Robot Voice) to add clips here.', w * 0.5, h * 0.5);
    }

    // Draw clips
    forgeUI.badgeRects = [];
    const clipColors = ['#38bdf8', '#22d3ee', '#a78bfa', '#34d399', '#f59e0b', '#fb7185'];
    state.forgeClips.forEach((c) => {
      const cr = getClipRect(c, pps);
      const isSel = c.uid === state.forgeSelectedUid;
      const isDropHover = c.uid === state.forgeHoverDropUid;
      const baseColor = clipColors[c.laneIndex % clipColors.length];
      const activeFx = getActiveClipStack(c);

      ctx.save();
      // Rounded clip body
      roundRectPath(ctx, cr.x, cr.y, cr.w, cr.h, 7);
      ctx.fillStyle = card2;
      ctx.fill();
      ctx.clip();

      // Liquid potion fill painted behind waveform
      if (activeFx) {
        const avgMix = Math.min(1, activeFx.reduce((s, f) => s + f.mix, 0) / Math.max(1, activeFx.length) * 1.15);
        const liqH = Math.max(8, (cr.h - 4) * (0.28 + avgMix * 0.62));
        const liqY = cr.y + cr.h - liqH;
        const grad = ctx.createLinearGradient(cr.x, liqY, cr.x + cr.w, cr.y + cr.h);
        activeFx.forEach((f, idx) => {
          const def = getPotionDef(f.id);
          const stop = activeFx.length === 1 ? 0 : idx / (activeFx.length - 1);
          grad.addColorStop(stop, `${def.color}55`);
        });
        if (activeFx.length === 1) {
          grad.addColorStop(1, `${getPotionDef(activeFx[0].id).color}22`);
        }
        ctx.fillStyle = grad;
        ctx.fillRect(cr.x, liqY, cr.w, liqH);
        // Glossy liquid surface line
        const topDef = getPotionDef(activeFx[0].id);
        ctx.strokeStyle = `${topDef.color}cc`;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(cr.x, liqY);
        ctx.lineTo(cr.x + cr.w, liqY);
        ctx.stroke();
      } else {
        ctx.fillStyle = `${baseColor}20`;
        ctx.fillRect(cr.x, cr.y, cr.w, cr.h);
      }

      // Waveform peaks
      if (c.peaks && c.peaks.length) {
        const iStart = Math.floor(c.trimStart * c.peaks.length);
        const iEnd = Math.max(iStart + 1, Math.floor(c.trimEnd * c.peaks.length));
        const slice = iEnd - iStart;
        const barW = cr.w / slice;
        ctx.fillStyle = isSel ? '#fff' : baseColor;
        ctx.globalAlpha = 0.85;
        for (let i = 0; i < slice; i++) {
          const pIdx = c.reversed ? (iEnd - 1 - i) : (iStart + i);
          const amp = Math.max(0.04, c.peaks[pIdx] || 0);
          const bh = amp * (cr.h - 14) * Math.min(1.25, c.gain);
          ctx.fillRect(cr.x + i * barW, cr.y + cr.h * 0.5 - bh * 0.5, Math.max(1, barW - 0.5), bh);
        }
        ctx.globalAlpha = 1;
      }

      // Fade ramp overlays
      const playDur = getClipPlayDur(c, 1);
      const fiPx = Math.min(cr.w * 0.48, (c.fadeIn / Math.max(0.01, playDur)) * cr.w);
      const foPx = Math.min(cr.w * 0.48, (c.fadeOut / Math.max(0.01, playDur)) * cr.w);
      if (fiPx > 1) {
        ctx.fillStyle = 'rgba(0,0,0,0.44)';
        ctx.beginPath();
        ctx.moveTo(cr.x, cr.y);
        ctx.lineTo(cr.x + fiPx, cr.y);
        ctx.lineTo(cr.x, cr.y + cr.h);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.85)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(cr.x, cr.y + cr.h);
        ctx.lineTo(cr.x + fiPx, cr.y);
        ctx.stroke();
      }
      if (foPx > 1) {
        ctx.fillStyle = 'rgba(0,0,0,0.44)';
        ctx.beginPath();
        ctx.moveTo(cr.x + cr.w, cr.y);
        ctx.lineTo(cr.x + cr.w - foPx, cr.y);
        ctx.lineTo(cr.x + cr.w, cr.y + cr.h);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.85)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(cr.x + cr.w - foPx, cr.y);
        ctx.lineTo(cr.x + cr.w, cr.y + cr.h);
        ctx.stroke();
      }

      // Clip label
      ctx.fillStyle = text;
      ctx.font = '700 10.5px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const labelTxt = `${c.reversed ? '⇄ ' : ''}${c.name}`;
      ctx.fillText(labelTxt, cr.x + 6, cr.y + 4, Math.max(8, cr.w - 42));

      // Top corner fade handles
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.beginPath();
      ctx.arc(cr.x + Math.max(4, fiPx), cr.y + 5, 3.2, 0, Math.PI * 2);
      ctx.arc(cr.x + cr.w - Math.max(4, foPx), cr.y + 5, 3.2, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();

      // Clip border
      roundRectPath(ctx, cr.x, cr.y, cr.w, cr.h, 7);
      ctx.strokeStyle = isDropHover ? '#facc15' : (isSel ? '#ffffff' : baseColor);
      ctx.lineWidth = isDropHover ? 2.8 : (isSel ? 2 : 1.3);
      ctx.stroke();

      // Potion badge (clickable)
      if (activeFx) {
        const bw = Math.min(48, 16 + activeFx.length * 8);
        const bh = 16;
        const bx = cr.x + cr.w - bw - 5;
        const by = cr.y + cr.h - bh - 4;
        roundRectPath(ctx, bx, by, bw, bh, 8);
        ctx.fillStyle = 'rgba(10,14,22,0.88)';
        ctx.fill();
        ctx.strokeStyle = getPotionDef(activeFx[0].id).color;
        ctx.lineWidth = 1.2;
        ctx.stroke();
        activeFx.slice(0, 3).forEach((f, idx) => {
          ctx.fillStyle = getPotionDef(f.id).color;
          ctx.beginPath();
          ctx.arc(bx + 8 + idx * 7, by + bh * 0.5, 2.8, 0, Math.PI * 2);
          ctx.fill();
        });
        ctx.fillStyle = '#fff';
        ctx.font = '700 9px ui-monospace, monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${activeFx.length}`, bx + bw - 5, by + bh * 0.5 + 0.5);
        forgeUI.badgeRects.push({ uid: c.uid, x: bx, y: by, w: bw, h: bh });
      }
    });

    // Automatic same-lane overlap crossfade X overlays
    const { overlaps } = computeSameLaneOverlaps(state.forgeClips);
    overlaps.forEach((ov) => {
      const x1 = ov.start * pps;
      const x2 = ov.end * pps;
      const y1 = ov.laneIndex * FORGE_LANE_H + 5;
      const y2 = y1 + FORGE_LANE_H - 10;
      ctx.save();
      ctx.fillStyle = 'rgba(250, 204, 21, 0.14)';
      ctx.fillRect(x1, y1, Math.max(2, x2 - x1), y2 - y1);
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.85)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
      ctx.moveTo(x1, y2); ctx.lineTo(x2, y1);
      ctx.stroke();
      ctx.restore();
    });

    // Pouring droplets animation
    state.forgeDroplets.forEach((d) => {
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, d.life));
      ctx.fillStyle = d.color;
      ctx.beginPath();
      ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    });

    // Knife hover cut-line
    if (state.forgeKnife && forgeUI.knifeHover && forgeUI.knifeHover.clip) {
      const c = forgeUI.knifeHover.clip;
      const y1 = c.laneIndex * FORGE_LANE_H + 2;
      const y2 = y1 + FORGE_LANE_H - 4;
      ctx.save();
      ctx.strokeStyle = '#f43f5e';
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(forgeUI.knifeHover.x, y1);
      ctx.lineTo(forgeUI.knifeHover.x, y2);
      ctx.stroke();
      ctx.restore();
    }

    // Playhead line
    const phX = state.forgePlayhead * pps;
    ctx.strokeStyle = '#facc15';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(phX, 0);
    ctx.lineTo(phX, h);
    ctx.stroke();
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function hitTestForgeClip(mx, my, pps) {
    // Check potion badges first
    for (let i = forgeUI.badgeRects.length - 1; i >= 0; i--) {
      const b = forgeUI.badgeRects[i];
      if (mx >= b.x && mx <= b.x + b.w && my >= b.y && my <= b.y + b.h) {
        return { zone: 'badge', clip: state.forgeClips.find((c) => c.uid === b.uid) };
      }
    }
    for (let i = state.forgeClips.length - 1; i >= 0; i--) {
      const c = state.forgeClips[i];
      const cr = getClipRect(c, pps);
      if (mx >= cr.x && mx <= cr.x + cr.w && my >= cr.y && my <= cr.y + cr.h) {
        const playDur = getClipPlayDur(c, 1);
        const fiPx = Math.min(cr.w * 0.48, (c.fadeIn / Math.max(0.01, playDur)) * cr.w);
        const foPx = Math.min(cr.w * 0.48, (c.fadeOut / Math.max(0.01, playDur)) * cr.w);
        if (Math.hypot(mx - (cr.x + Math.max(4, fiPx)), my - (cr.y + 5)) <= 10) return { zone: 'fadeIn', clip: c };
        if (Math.hypot(mx - (cr.x + cr.w - Math.max(4, foPx)), my - (cr.y + 5)) <= 10) return { zone: 'fadeOut', clip: c };
        if (mx - cr.x <= 8) return { zone: 'edgeL', clip: c };
        if (cr.x + cr.w - mx <= 8) return { zone: 'edgeR', clip: c };
        return { zone: 'body', clip: c };
      }
    }
    return null;
  }

  function sliceClipAtTime(clip, cutTimeSec) {
    const playDur = getClipPlayDur(clip, 1);
    const localT = cutTimeSec - clip.offset;
    if (localT < 0.04 || localT > playDur - 0.04) {
      toast('Slice point too close to clip edge');
      return;
    }
    pushForgeHistory();
    const frac = localT / playDur;
    const splitTrim = clip.trimStart + (clip.trimEnd - clip.trimStart) * frac;
    const right = {
      ...clip,
      uid: `c${state.forgeNextUid++}`,
      name: `${clip.name} (B)`,
      offset: +(clip.offset + localT).toFixed(3),
      trimStart: splitTrim,
      fadeIn: 0,
      fx: Array.isArray(clip.fx) ? clip.fx.map((f) => ({ ...f })) : [],
    };
    clip.trimEnd = splitTrim;
    clip.fadeOut = 0;
    state.forgeClips.push(right);
    state.forgeSelectedUid = right.uid;
    syncForgeCount();
    renderForge();
    toast(`Sliced "${clip.name}" at ${cutTimeSec.toFixed(2)}s`);
  }

  function pourPotionOntoClip(clip, potionId, amount = 0.3) {
    if (!clip) return;
    pushForgeHistory();
    if (!Array.isArray(clip.fx)) clip.fx = [];
    const existing = clip.fx.find((f) => f.id === potionId);
    if (existing) {
      existing.on = true;
      existing.mix = Math.min(1, +(existing.mix + amount).toFixed(2));
    } else {
      clip.fx.push({ id: potionId, mix: Math.max(0.15, Math.min(1, amount)), on: true });
    }
    const def = getPotionDef(potionId);
    spawnPourDroplets(clip, def.color);
    state.forgeSelectedUid = clip.uid;
    updateClipBar();
    drawForgeTimeline();
    if (state.forgePopoverUid === clip.uid) renderClipFxPopover(clip);
    toast(`Poured ${def.label} onto "${clip.name}"`);
  }

  function renderClipFxPopover(clip) {
    const pop = $('#clip-fx-popover');
    if (!pop) return;
    if (!clip) {
      pop.classList.add('hidden');
      state.forgePopoverUid = null;
      return;
    }
    state.forgePopoverUid = clip.uid;
    if (!Array.isArray(clip.fx)) clip.fx = [];

    pop.classList.remove('hidden');
    pop.innerHTML = `
      <div class="clip-fx-head">
        <strong>⚗ ${clip.name.slice(0, 22)}</strong>
        <button class="btn tiny" data-fx="close">×</button>
      </div>
      <div class="clip-fx-list"></div>
      <div class="clip-fx-actions">
        <button class="btn tiny" data-fx="dry" title="Hold to audition dry">Hold: Dry</button>
        <button class="btn tiny" data-fx="wash">Wash Off All</button>
      </div>
    `;
    const list = pop.querySelector('.clip-fx-list');
    if (!clip.fx.length) {
      list.innerHTML = `<div class="muted tiny-text" style="padding:6px 2px;">No clip potions yet. Drag a flask onto this clip (or click a potion below to add).</div>`;
      const addRow = document.createElement('div');
      addRow.className = 'btn-row';
      addRow.style.marginTop = '4px';
      POTION_DEFS.forEach((p) => {
        const b = document.createElement('button');
        b.className = 'btn tiny';
        b.style.borderColor = p.color;
        b.textContent = `+ ${p.label.split(' ')[0]}`;
        b.onclick = () => pourPotionOntoClip(clip, p.id, 0.35);
        addRow.appendChild(b);
      });
      list.appendChild(addRow);
    } else {
      clip.fx.forEach((entry, idx) => {
        const def = getPotionDef(entry.id);
        const row = document.createElement('div');
        row.className = 'clip-fx-row' + (entry.on ? '' : ' off');
        row.innerHTML = `
          <span class="clip-fx-dot" style="background:${def.color};" title="Toggle on/off"></span>
          <div style="min-width:0;">
            <div style="font-size:10.5px;font-weight:700;">${def.label}</div>
            <input type="range" min="0" max="1" step="0.01" value="${entry.mix}" style="accent-color:${def.color};" />
          </div>
          <span class="mono" style="text-align:right;">${Math.round(entry.mix * 100)}%</span>
          <div class="clip-fx-order">
            <button data-dir="up" ${idx === 0 ? 'disabled' : ''}>▲</button>
            <button data-dir="dn" ${idx === clip.fx.length - 1 ? 'disabled' : ''}>▼</button>
          </div>
        `;
        row.querySelector('.clip-fx-dot').onclick = () => {
          pushForgeHistory();
          entry.on = !entry.on;
          renderClipFxPopover(clip);
          updateClipBar();
          drawForgeTimeline();
        };
        const sl = row.querySelector('input[type="range"]');
        const pctEl = row.querySelector('.mono');
        sl.oninput = () => {
          entry.mix = parseFloat(sl.value);
          pctEl.textContent = `${Math.round(entry.mix * 100)}%`;
          drawForgeTimeline();
        };
        row.querySelector('[data-dir="up"]').onclick = () => {
          if (idx === 0) return;
          pushForgeHistory();
          [clip.fx[idx - 1], clip.fx[idx]] = [clip.fx[idx], clip.fx[idx - 1]];
          renderClipFxPopover(clip);
          drawForgeTimeline();
        };
        row.querySelector('[data-dir="dn"]').onclick = () => {
          if (idx >= clip.fx.length - 1) return;
          pushForgeHistory();
          [clip.fx[idx], clip.fx[idx + 1]] = [clip.fx[idx + 1], clip.fx[idx]];
          renderClipFxPopover(clip);
          drawForgeTimeline();
        };
        list.appendChild(row);
      });
    }

    pop.querySelector('[data-fx="close"]').onclick = () => renderClipFxPopover(null);
    pop.querySelector('[data-fx="wash"]').onclick = () => {
      pushForgeHistory();
      clip.fx = [];
      renderClipFxPopover(clip);
      updateClipBar();
      drawForgeTimeline();
      toast('Washed off all clip potions');
    };
    const dryBtn = pop.querySelector('[data-fx="dry"]');
    const startDry = async () => {
      state.forgeDryHoldUid = clip.uid;
      dryBtn.classList.add('active');
      await playSingleClipDry(clip);
    };
    const stopDry = () => {
      state.forgeDryHoldUid = null;
      dryBtn.classList.remove('active');
      stopForge();
    };
    dryBtn.onmousedown = startDry;
    dryBtn.onmouseup = stopDry;
    dryBtn.onmouseleave = stopDry;

    // Position popover near clip
    const canvas = $('#forge-timeline-canvas');
    if (canvas) {
      const rect = canvas.getBoundingClientRect();
      const pps = getForgePxPerSec(rect.width);
      const cr = getClipRect(clip, pps);
      const left = Math.max(82, Math.min(rect.width - 200, cr.x + cr.w * 0.5 - 50));
      const top = Math.max(32, Math.min(340, cr.y + 34));
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;
    }
  }

  async function playSingleClipDry(clip) {
    stopForge();
    const ctx = ensureAudio();
    const rawBuf = await getClipBuffer(clip);
    const buf = clip.reversed ? getReversedBuffer(ctx, rawBuf) : rawBuf;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = Math.max(0.25, clip.pitch);
    const start = clip.trimStart * buf.duration;
    const dur = Math.max(0.03, (clip.trimEnd - clip.trimStart) * buf.duration);
    const g = ctx.createGain();
    g.gain.value = clip.gain;
    src.connect(g).connect(ctx.destination);
    src.start(ctx.currentTime, start, dur);
    state.forgeSources.push(src);
  }

  async function renderClipInPlace(clip) {
    if (!clip) return;
    toast(`Bouncing "${clip.name}"...`);
    const rawBuf = await getClipBuffer(clip);
    const sr = 44100;
    const fxStack = getActiveClipStack(clip);
    const tapeRate = fxStack ? stackTapeRate(fxStack) : 1;
    const playRate = Math.max(0.25, clip.pitch * tapeRate);
    const rawDur = Math.max(0.04, (clip.trimEnd - clip.trimStart) * rawBuf.duration);
    const outDur = rawDur / playRate;
    const tail = fxStack && fxStack.some((f) => f.id === 'reverb' || f.id === 'echo') ? 1.1 : 0.04;
    const off = new OfflineAudioContext(2, Math.ceil((outDur + tail) * sr), sr);
    const buf = clip.reversed ? getReversedBuffer(off, rawBuf) : rawBuf;
    const src = off.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = playRate;
    const env = off.createGain();
    applyClipFadeEnvelope(env.gain, 0, outDur, clip.fadeIn, clip.fadeOut, clip.gain);
    src.connect(env);
    if (fxStack) {
      connectPotionStack(off, env, off.destination, fxStack, buildImpulse(off, 2.2, 2.8));
    } else {
      env.connect(off.destination);
    }
    src.start(0, clip.trimStart * buf.duration, rawDur);
    const rendered = await off.startRendering();
    pushForgeHistory();
    clip.buffer = rendered;
    clip.peaks = extractPeaksFromBuffer(rendered, 200);
    clip.duration = rendered.duration;
    clip.trimStart = 0;
    clip.trimEnd = 1;
    clip.pitch = 1;
    clip.fadeIn = 0;
    clip.fadeOut = 0;
    clip.reversed = false;
    clip.gain = 0.9;
    clip.fx = [];
    renderForge();
    renderClipFxPopover(null);
    toast(`Bounced "${clip.name}" in place`);
  }

  function applyClipFadeEnvelope(gainParam, t0, playDur, fadeInSec, fadeOutSec, peak = 0.9) {
    const fi = Math.min(playDur * 0.49, Math.max(0, fadeInSec));
    const fo = Math.min(playDur * 0.49, Math.max(0, fadeOutSec));
    if (fi > 0.004) {
      gainParam.setValueAtTime(0.0001, t0);
      gainParam.linearRampToValueAtTime(peak, t0 + fi);
    } else {
      gainParam.setValueAtTime(peak, t0);
    }
    if (fo > 0.004) {
      gainParam.setValueAtTime(peak, t0 + Math.max(fi, playDur - fo));
      gainParam.linearRampToValueAtTime(0.0001, t0 + playDur);
    }
  }

  function bindForgeCanvasEvents() {
    if (forgeUI.bound) return;
    const canvas = $('#forge-timeline-canvas');
    const ruler = $('#forge-ruler-canvas');
    if (!canvas || !ruler) return;
    forgeUI.bound = true;

    // Ruler: click to seek, drag for range, dblclick to clear range
    ruler.addEventListener('pointerdown', (e) => {
      const rect = ruler.getBoundingClientRect();
      const pps = getForgePxPerSec(rect.width);
      const t = Math.max(0, (e.clientX - rect.left) / pps);
      forgeUI.rulerDrag = { startSec: t, curSec: t, moved: false };
      ruler.setPointerCapture(e.pointerId);
    });
    ruler.addEventListener('pointermove', (e) => {
      if (!forgeUI.rulerDrag) return;
      const rect = ruler.getBoundingClientRect();
      const pps = getForgePxPerSec(rect.width);
      const t = Math.max(0, (e.clientX - rect.left) / pps);
      if (Math.abs(t - forgeUI.rulerDrag.startSec) > 0.06) forgeUI.rulerDrag.moved = true;
      forgeUI.rulerDrag.curSec = t;
      if (forgeUI.rulerDrag.moved) {
        state.forgeRange = {
          start: Math.min(forgeUI.rulerDrag.startSec, t),
          end: Math.max(forgeUI.rulerDrag.startSec, t),
        };
      }
      drawForgeTimeline();
    });
    ruler.addEventListener('pointerup', () => {
      if (forgeUI.rulerDrag && !forgeUI.rulerDrag.moved) {
        state.forgePlayhead = forgeUI.rulerDrag.startSec;
      }
      forgeUI.rulerDrag = null;
      drawForgeTimeline();
    });
    ruler.addEventListener('dblclick', () => {
      state.forgeRange = null;
      drawForgeTimeline();
      toast('Cleared Forge range');
    });

    // Timeline pointer events
    canvas.addEventListener('pointerdown', (e) => {
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const pps = getForgePxPerSec(rect.width);
      const hit = hitTestForgeClip(mx, my, pps);

      if (!hit) {
        state.forgeSelectedUid = null;
        state.forgePlayhead = Math.max(0, mx / pps);
        renderClipFxPopover(null);
        updateClipBar();
        drawForgeTimeline();
        return;
      }

      if (hit.zone === 'badge') {
        state.forgeSelectedUid = hit.clip.uid;
        updateClipBar();
        renderClipFxPopover(hit.clip);
        drawForgeTimeline();
        return;
      }

      if (state.forgeKnife) {
        sliceClipAtTime(hit.clip, mx / pps);
        return;
      }

      state.forgeSelectedUid = hit.clip.uid;
      if (state.forgePopoverUid && state.forgePopoverUid !== hit.clip.uid) {
        renderClipFxPopover(null);
      }
      updateClipBar();
      let mode = 'move';
      if (hit.zone === 'fadeIn') mode = 'fadeIn';
      else if (hit.zone === 'fadeOut') mode = 'fadeOut';
      else if (hit.zone === 'edgeL') mode = e.shiftKey ? 'stretchL' : 'trimL';
      else if (hit.zone === 'edgeR') mode = e.shiftKey ? 'stretchR' : 'trimR';

      forgeUI.drag = {
        mode,
        clip: hit.clip,
        startX: mx,
        startY: my,
        origOffset: hit.clip.offset,
        origTrimStart: hit.clip.trimStart,
        origTrimEnd: hit.clip.trimEnd,
        origPitch: hit.clip.pitch,
        origLane: hit.clip.laneIndex,
        origFadeIn: hit.clip.fadeIn,
        origFadeOut: hit.clip.fadeOut,
        pushed: false,
      };
      canvas.setPointerCapture(e.pointerId);
      drawForgeTimeline();
    });

    canvas.addEventListener('pointermove', (e) => {
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const pps = getForgePxPerSec(rect.width);

      if (state.forgeKnife && !forgeUI.drag) {
        const hit = hitTestForgeClip(mx, my, pps);
        forgeUI.knifeHover = hit ? { x: mx, y: my, time: mx / pps, clip: hit.clip } : null;
        drawForgeTimeline();
        return;
      }

      if (!forgeUI.drag) {
        const hit = hitTestForgeClip(mx, my, pps);
        if (!hit) canvas.style.cursor = state.forgeKnife ? 'crosshair' : 'default';
        else if (hit.zone === 'badge') canvas.style.cursor = 'pointer';
        else if (hit.zone === 'edgeL' || hit.zone === 'edgeR') canvas.style.cursor = 'ew-resize';
        else if (hit.zone === 'fadeIn' || hit.zone === 'fadeOut') canvas.style.cursor = 'ns-resize';
        else canvas.style.cursor = 'grab';
        return;
      }

      const d = forgeUI.drag;
      if (!d.pushed) { pushForgeHistory(); d.pushed = true; }
      const c = d.clip;
      const dx = mx - d.startX;
      const dtSec = dx / pps;
      const effDur = getClipEffDur(c);
      const targets = getClipSnapTargets(c.uid);

      if (d.mode === 'move') {
        const rawOff = d.origOffset + dtSec;
        const snappedStart = snapTime(rawOff, targets, pps);
        c.offset = +snappedStart.toFixed(3);
        const newLane = Math.max(0, Math.min(FORGE_LANE_COUNT - 1, Math.floor(my / FORGE_LANE_H)));
        c.laneIndex = newLane;
      } else if (d.mode === 'trimR') {
        const deltaTrim = (dtSec * c.pitch) / effDur;
        c.trimEnd = Math.max(c.trimStart + 0.04, Math.min(1, d.origTrimEnd + deltaTrim));
      } else if (d.mode === 'trimL') {
        const deltaTrim = (dtSec * c.pitch) / effDur;
        const nextTS = Math.max(0, Math.min(c.trimEnd - 0.04, d.origTrimStart + deltaTrim));
        const usedSec = ((nextTS - d.origTrimStart) * effDur) / Math.max(0.25, c.pitch);
        c.trimStart = nextTS;
        c.offset = Math.max(0, +(d.origOffset + usedSec).toFixed(3));
      } else if (d.mode === 'stretchR' || d.mode === 'stretchL') {
        const origSpan = Math.max(0.05, ((d.origTrimEnd - d.origTrimStart) * effDur) / Math.max(0.25, d.origPitch));
        const nextSpan = Math.max(0.12, origSpan + (d.mode === 'stretchR' ? dtSec : -dtSec));
        c.pitch = Math.max(0.35, Math.min(2.4, d.origPitch * (origSpan / nextSpan)));
        if (d.mode === 'stretchL') c.offset = Math.max(0, +(d.origOffset + (origSpan - nextSpan)).toFixed(3));
      } else if (d.mode === 'fadeIn') {
        const playDur = getClipPlayDur(c, 1);
        c.fadeIn = Math.max(0, Math.min(playDur * 0.48, d.origFadeIn + dtSec));
      } else if (d.mode === 'fadeOut') {
        const playDur = getClipPlayDur(c, 1);
        c.fadeOut = Math.max(0, Math.min(playDur * 0.48, d.origFadeOut - dtSec));
      }
      updateClipBar();
      drawForgeTimeline();
    });

    canvas.addEventListener('pointerup', () => {
      forgeUI.drag = null;
      drawForgeTimeline();
    });
    canvas.addEventListener('pointerleave', () => {
      forgeUI.knifeHover = null;
      drawForgeTimeline();
    });

    // Scroll on clip = Volume, Alt+Scroll = Pitch
    canvas.addEventListener('wheel', (e) => {
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const pps = getForgePxPerSec(rect.width);
      const hit = hitTestForgeClip(mx, my, pps);
      if (!hit || !hit.clip) return;
      e.preventDefault();
      const c = hit.clip;
      state.forgeSelectedUid = c.uid;
      const delta = e.deltaY < 0 ? 1 : -1;
      if (e.altKey) {
        c.pitch = Math.max(0.4, Math.min(2.0, +(c.pitch + delta * 0.04).toFixed(2)));
        toast(`Pitch: ${c.pitch.toFixed(2)}×`);
      } else {
        c.gain = Math.max(0, Math.min(1.5, +(c.gain + delta * 0.05).toFixed(2)));
        toast(`Vol: ${Math.round(c.gain * 100)}%`);
      }
      updateClipBar();
      drawForgeTimeline();
    }, { passive: false });

    // Drag & Drop potion flasks onto Forge clips
    canvas.addEventListener('dragover', (e) => {
      if (!state.forgeDragPotionId) return;
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const pps = getForgePxPerSec(rect.width);
      const hit = hitTestForgeClip(mx, my, pps);
      const nextUid = hit && hit.clip ? hit.clip.uid : null;
      if (nextUid !== state.forgeHoverDropUid) {
        state.forgeHoverDropUid = nextUid;
        canvas.classList.toggle('drop-hover', !!nextUid);
        drawForgeTimeline();
      }
    });
    canvas.addEventListener('dragleave', () => {
      state.forgeHoverDropUid = null;
      canvas.classList.remove('drop-hover');
      drawForgeTimeline();
    });
    canvas.addEventListener('drop', (e) => {
      e.preventDefault();
      const pid = state.forgeDragPotionId || (e.dataTransfer && e.dataTransfer.getData('text/potion-id'));
      state.forgeDragPotionId = null;
      state.forgeHoverDropUid = null;
      canvas.classList.remove('drop-hover');
      if (!pid) return;
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const pps = getForgePxPerSec(rect.width);
      const hit = hitTestForgeClip(mx, my, pps);
      if (hit && hit.clip) {
        pourPotionOntoClip(hit.clip, pid, 0.35);
      } else {
        toast('Drop a potion flask directly onto a Forge clip');
      }
      drawForgeTimeline();
    });
  }

  function renderForge() {
    renderForgeLaneHeaders();
    bindForgeCanvasEvents();
    updateUndoRedoBtns();
    updateClipBar();
    drawForgeTimeline();
  }

  function stopForge() {
    state.forgeSources.forEach((s) => { try { s.stop(); } catch (_) {} });
    state.forgeSources = [];
    state.forgePlaying = false;
    if (state.forgePlayRAF) {
      cancelAnimationFrame(state.forgePlayRAF);
      state.forgePlayRAF = null;
    }
    drawForgeTimeline();
  }

  function getActiveForgeClips() {
    const anySolo = state.forgeLaneMeta.some((m) => m.solo);
    return state.forgeClips.filter((c) => {
      const m = state.forgeLaneMeta[c.laneIndex];
      return m && !m.muted && (!anySolo || m.solo);
    });
  }

  async function playForge() {
    const clips = getActiveForgeClips();
    if (!clips.length) return toast('No audible clips in Forge');
    stopForge();
    const ctx = ensureAudio();
    $('#forge-status').textContent = 'Decoding clips...';
    const bufs = await Promise.all(clips.map((c) => getClipBuffer(c)));
    const ir = state.reverbIR || buildImpulse(ctx, 2.2, 2.8);

    const tapeRates = new Map();
    clips.forEach((c) => {
      const stack = getActiveClipStack(c);
      tapeRates.set(c.uid, stack ? stackTapeRate(stack) : potionRate(state.potions));
    });
    const { clipXfade } = computeSameLaneOverlaps(clips, tapeRates);

    const startFrom = state.forgeRange ? state.forgeRange.start : 0;
    const now = ctx.currentTime + 0.03;
    let maxEnd = startFrom + 0.5;

    clips.forEach((c, i) => {
      const rawBuf = bufs[i];
      const buf = c.reversed ? getReversedBuffer(ctx, rawBuf) : rawBuf;
      const fxStack = getActiveClipStack(c);
      const tRate = tapeRates.get(c.uid) || 1;
      const effRate = Math.max(0.25, tRate * c.pitch);
      const start = c.trimStart * buf.duration;
      const rawDur = Math.max(0.03, (c.trimEnd - c.trimStart) * buf.duration);
      const playDur = rawDur / effRate;
      const clipEnd = c.offset + playDur;
      if (state.forgeRange && (clipEnd < state.forgeRange.start || c.offset > state.forgeRange.end)) return;
      maxEnd = Math.max(maxEnd, clipEnd);

      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = effRate;

      const xfade = clipXfade.get(c.uid) || { inDur: 0, outDur: 0 };
      const env = ctx.createGain();
      const t0 = now + Math.max(0, c.offset - startFrom);
      applyClipFadeEnvelope(env.gain, t0, playDur, Math.max(c.fadeIn, xfade.inDur), Math.max(c.fadeOut, xfade.outDur), c.gain);

      const pan = ctx.createStereoPanner();
      pan.pan.value = c.pan;
      src.connect(env).connect(pan);

      if (fxStack) {
        connectPotionStack(ctx, pan, ctx.destination, fxStack, ir);
      } else {
        connectPotions(ctx, pan, ctx.destination, state.potions, ir);
      }

      src.start(t0, start, rawDur);
      state.forgeSources.push(src);
    });

    state.forgePlaying = true;
    state.forgePlayStartCtx = now;
    state.forgePlayStartOffset = startFrom;
    const stopAt = state.forgeRange ? state.forgeRange.end : maxEnd;
    const tick = () => {
      if (!state.forgePlaying) return;
      state.forgePlayhead = state.forgePlayStartOffset + Math.max(0, ctx.currentTime - state.forgePlayStartCtx);
      if (state.forgePlayhead >= stopAt) {
        stopForge();
        return;
      }
      drawForgeTimeline();
      state.forgePlayRAF = requestAnimationFrame(tick);
    };
    state.forgePlayRAF = requestAnimationFrame(tick);
    $('#forge-status').textContent = `Playing ${clips.length} clip(s) across timeline.`;
  }

  // ---- ROBOT VOICE SYNTHESIZER ----
  const FORMANT_TABLE = {
    a: [730, 1090, 2440], e: [530, 1840, 2480], i: [320, 2290, 3010],
    o: [570, 840, 2410], u: [350, 870, 2240], default: [500, 1450, 2450],
  };

  async function synthesizeRobotVoiceBuffer(text, pitchHz = 132, modHz = 58, speed = 1.0) {
    const clean = (text || 'HARBOR HEAT').trim();
    const chars = clean.split('');
    const sr = 44100;
    const stepDur = 0.082 / Math.max(0.4, speed);
    const totalDur = Math.max(0.35, chars.length * stepDur + 0.25);
    const off = new OfflineAudioContext(1, Math.ceil(totalDur * sr), sr);

    const out = off.createGain();
    out.gain.value = 0.72;
    out.connect(off.destination);

    let voiceBus = out;
    if (modHz > 1) {
      const ring = off.createGain();
      ring.gain.value = 0.55;
      const carrier = off.createOscillator();
      carrier.type = 'sine';
      carrier.frequency.value = modHz;
      const modGain = off.createGain();
      modGain.gain.value = 0.45;
      carrier.connect(modGain).connect(ring.gain);
      carrier.start(0);
      carrier.stop(totalDur);
      ring.connect(out);
      voiceBus = ring;
    }

    const noiseBuf = off.createBuffer(1, Math.floor(sr * 0.06), sr);
    const nd = noiseBuf.getChannelData(0);
    let seed = 4219;
    for (let i = 0; i < nd.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      nd[i] = (seed / 0x3fffffff) - 1;
    }

    chars.forEach((ch, idx) => {
      const t = idx * stepDur;
      const low = ch.toLowerCase();
      if (ch === ' ' || ch === ',' || ch === '.') return;
      const isVowel = 'aeiouy'.includes(low);
      if (isVowel || /[a-z0-9]/.test(low)) {
        const formants = FORMANT_TABLE[low] || FORMANT_TABLE.default;
        const osc = off.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(pitchHz + (((idx * 17) % 5) * 1.5 - 3), t);
        const amp = off.createGain();
        amp.gain.setValueAtTime(0.0001, t);
        amp.gain.linearRampToValueAtTime(isVowel ? 0.55 : 0.34, t + 0.012);
        amp.gain.exponentialRampToValueAtTime(0.0001, t + stepDur * 0.96);
        formants.forEach((freq, fi) => {
          const bp = off.createBiquadFilter();
          bp.type = 'bandpass';
          bp.frequency.setValueAtTime(freq, t);
          bp.Q.value = fi === 0 ? 5.5 : 7.5;
          const fg = off.createGain();
          fg.gain.value = fi === 0 ? 0.6 : (fi === 1 ? 0.4 : 0.25);
          osc.connect(bp).connect(fg).connect(amp);
        });
        amp.connect(voiceBus);
        osc.start(t);
        osc.stop(t + stepDur);
        if (!isVowel) {
          const ns = off.createBufferSource();
          ns.buffer = noiseBuf;
          const hp = off.createBiquadFilter();
          hp.type = 'highpass';
          hp.frequency.value = 1800;
          const ng = off.createGain();
          ng.gain.setValueAtTime(0.18, t);
          ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.04);
          ns.connect(hp).connect(ng).connect(voiceBus);
          ns.start(t);
        }
      }
    });
    return off.startRendering();
  }

  function bufferToWavBlob(buf) {
    const ch = buf.numberOfChannels;
    const len = buf.length * ch * 2 + 44;
    const view = new DataView(new ArrayBuffer(len));
    const writeStr = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF'); view.setUint32(4, len - 8, true);
    writeStr(8, 'WAVE'); writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, ch, true); view.setUint32(24, buf.sampleRate, true);
    view.setUint32(28, buf.sampleRate * ch * 2, true);
    view.setUint16(32, ch * 2, true); view.setUint16(34, 16, true);
    writeStr(36, 'data'); view.setUint32(40, len - 44, true);
    let offset = 44;
    for (let i = 0; i < buf.length; i++) {
      for (let c = 0; c < ch; c++) {
        const s = Math.max(-1, Math.min(1, buf.getChannelData(c)[i]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        offset += 2;
      }
    }
    return new Blob([view], { type: 'audio/wav' });
  }

  async function saveWav(blob, filename) {
    let data = { ok: true, path: filename };
    if (!state.readOnly) {
      const res = await fetch(`/api/export?name=${encodeURIComponent(filename)}`, { method: 'POST', body: blob });
      data = await res.json();
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return data;
  }

  function applyFadeEnvelope(gainParam, t0, playDur, fadeInFrac, fadeOutFrac, peak = 0.9) {
    const fi = Math.min(playDur * 0.49, Math.max(0, fadeInFrac * playDur * 0.45));
    const fo = Math.min(playDur * 0.49, Math.max(0, fadeOutFrac * playDur * 0.45));
    if (fi > 0.004) {
      gainParam.setValueAtTime(0.0001, t0);
      gainParam.linearRampToValueAtTime(peak, t0 + fi);
    } else {
      gainParam.setValueAtTime(peak, t0);
    }
    if (fo > 0.004) {
      gainParam.setValueAtTime(peak, t0 + Math.max(fi, playDur - fo));
      gainParam.linearRampToValueAtTime(0.0001, t0 + playDur);
    }
  }

  async function exportTrimmed() {
    if (!state.activeId) return toast('Select a sound first');
    toast('Rendering WAV...');
    const buf = await fetchBuffer(state.activeId);
    const data0 = buf.getChannelData(0);
    let sFrac = state.trimStart;
    let eFrac = state.trimEnd;
    if ($('#dock-autosnap').checked) {
      sFrac = snapZeroCrossing(data0, Math.round(sFrac * (data0.length - 1))) / Math.max(1, data0.length - 1);
      eFrac = snapZeroCrossing(data0, Math.round(eFrac * (data0.length - 1))) / Math.max(1, data0.length - 1);
    }
    const sr = 44100;
    const rate = potionRate(state.potions);
    const start = sFrac * buf.duration;
    const dur = Math.max(0.05, (eFrac - sFrac) * buf.duration);
    const playDur = dur / rate;
    const tail = state.potions.reverb > 0.05 || state.potions.echo > 0.05 ? 1.5 : 0.05;
    const off = new OfflineAudioContext(2, Math.ceil((playDur + tail) * sr), sr);
    const src = off.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    const env = off.createGain();
    applyFadeEnvelope(env.gain, 0, playDur, state.fadeIn, state.fadeOut, 0.92);
    src.connect(env);
    connectPotions(off, env, off.destination, state.potions, buildImpulse(off, 2.2, 2.8));
    src.start(0, start, dur);
    const rendered = await off.startRendering();
    const safe = ($('#dock-title').textContent || 'sound').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const out = await saveWav(bufferToWavBlob(rendered), `${safe}_trim.wav`);
    toast(`Saved ${out.path}`);
  }

  async function renderForgeTake(potions, jitter = false) {
    const clips = getActiveForgeClips();
    const bufs = await Promise.all(clips.map((c) => getClipBuffer(c)));
    const sr = 44100;

    const tapeRates = new Map();
    clips.forEach((c) => {
      const stack = getActiveClipStack(c);
      tapeRates.set(c.uid, stack ? stackTapeRate(stack) : potionRate(potions));
    });
    const { clipXfade } = computeSameLaneOverlaps(clips, tapeRates);

    let maxDur = 0.5;
    let needsTail = potions.reverb > 0.05 || potions.echo > 0.05;
    clips.forEach((c, i) => {
      const tRate = tapeRates.get(c.uid) || 1;
      const len = (c.trimEnd - c.trimStart) * bufs[i].duration;
      maxDur = Math.max(maxDur, c.offset + len / Math.max(0.25, tRate * c.pitch));
      const fx = getActiveClipStack(c);
      if (fx && fx.some((f) => f.id === 'reverb' || f.id === 'echo')) needsTail = true;
    });
    const tail = needsTail ? 1.6 : 0.1;
    const off = new OfflineAudioContext(2, Math.ceil((maxDur + tail) * sr), sr);
    const ir = buildImpulse(off, 2.2, 2.8);

    clips.forEach((c, i) => {
      const rawBuf = bufs[i];
      const buf = c.reversed ? getReversedBuffer(off, rawBuf) : rawBuf;
      const fxStack = getActiveClipStack(c);
      const tRate = tapeRates.get(c.uid) || 1;
      const effRate = Math.max(0.25, tRate * c.pitch * (jitter ? (0.94 + Math.random() * 0.12) : 1));
      const start = c.trimStart * buf.duration;
      const rawDur = Math.max(0.03, (c.trimEnd - c.trimStart) * buf.duration);
      const playDur = rawDur / effRate;

      const src = off.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = effRate;

      const xfade = clipXfade.get(c.uid) || { inDur: 0, outDur: 0 };
      const env = off.createGain();
      const t0 = c.offset + (jitter ? Math.random() * 0.04 : 0);
      applyClipFadeEnvelope(
        env.gain,
        t0,
        playDur,
        Math.max(c.fadeIn, xfade.inDur),
        Math.max(c.fadeOut, xfade.outDur),
        c.gain * (jitter ? (0.85 + Math.random() * 0.3) : 1)
      );

      const p = off.createStereoPanner();
      p.pan.value = Math.max(-1, Math.min(1, c.pan + (jitter ? (Math.random() * 0.25 - 0.125) : 0)));
      src.connect(env).connect(p);

      if (fxStack) {
        const jStack = jitter ? fxStack.map((f) => ({ ...f, mix: Math.max(0, Math.min(1, f.mix + (Math.random() * 0.16 - 0.08))) })) : fxStack;
        connectPotionStack(off, p, off.destination, jStack, ir);
      } else {
        connectPotions(off, p, off.destination, potions, ir);
      }
      src.start(t0, start, rawDur);
    });
    return off.startRendering();
  }

  async function exportForge(variations = 1) {
    if (!getActiveForgeClips().length) return toast('No audible clips in Forge');
    // Anvil strike feedback
    const btn = $('#forge-export');
    if (btn) {
      btn.classList.remove('anvil-strike');
      void btn.offsetWidth;
      btn.classList.add('anvil-strike');
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    for (let v = 1; v <= variations; v++) {
      const p = variations === 1 ? state.potions : Object.fromEntries(
        Object.entries(state.potions).map(([k, val]) => [k, Math.max(0, Math.min(1, val + (Math.random() * 0.2 - 0.1)))])
      );
      const rendered = await renderForgeTake(p, variations > 1);
      const name = variations === 1 ? `forge_${stamp}.wav` : `forge_${stamp}_v${v}.wav`;
      await saveWav(bufferToWavBlob(rendered), name);
    }
    $('#forge-status').textContent = `Exported ${variations} WAV file(s) to exports/.`;
    toast(`Exported ${variations} WAV file(s)!`);
  }

  // ---- POTIONS ----
  function updateCauldron() {
    const orb = $('#cauldron-orb');
    const lbl = $('#cauldron-label');
    if (!orb || !lbl) return;
    let total = 0, r = 0, g = 0, b = 0;
    const active = [];
    POTION_DEFS.forEach((p) => {
      const v = state.potions[p.id] || 0;
      if (v > 0.02) {
        total += v; r += p.rgb[0] * v; g += p.rgb[1] * v; b += p.rgb[2] * v;
        active.push(p.label.split(' ')[0]);
      }
    });
    if (total <= 0.02) {
      orb.style.background = 'var(--bg)';
      orb.style.boxShadow = 'none';
      lbl.textContent = 'Pure / Dry';
      return;
    }
    const col = `rgb(${Math.round(r / total)}, ${Math.round(g / total)}, ${Math.round(b / total)})`;
    orb.style.background = `radial-gradient(circle at 35% 30%, #fff, ${col} 45%, rgba(0,0,0,0.4) 100%)`;
    orb.style.boxShadow = `0 0 ${Math.min(20, 6 + total * 7)}px ${col}`;
    lbl.textContent = active.join(' + ');
  }

  function renderPotions() {
    const shelf = $('#potions-shelf');
    shelf.innerHTML = '';
    POTION_DEFS.forEach((p) => {
      const val = state.potions[p.id] || 0;
      const pct = Math.round(val * 100);
      const liqH = Math.round(val * 26);
      const liqY = 44 - liqH;
      const clipId = `clip-${p.id}`;

      const card = document.createElement('div');
      card.className = 'potion-card';
      card.draggable = true;
      card.title = `Drag ${p.label} onto a Forge clip to pour it`;
      card.style.setProperty('--pcolor', p.color);
      card.ondragstart = (e) => {
        state.forgeDragPotionId = p.id;
        card.classList.add('dragging-potion');
        if (e.dataTransfer) {
          e.dataTransfer.setData('text/potion-id', p.id);
          e.dataTransfer.effectAllowed = 'copy';
        }
      };
      card.ondragend = () => {
        state.forgeDragPotionId = null;
        state.forgeHoverDropUid = null;
        card.classList.remove('dragging-potion');
        const cv = $('#forge-timeline-canvas');
        if (cv) cv.classList.remove('drop-hover');
        drawForgeTimeline();
      };
      card.innerHTML = `
        <div class="potion-row">
          <div class="flask-wrap" title="Hold to pour · Double-click to empty">
            <svg viewBox="0 0 40 48">
              <defs><clipPath id="${clipId}"><path d="M15 6 H25 V17 L36 39 Q37 44 31 44 H9 Q3 44 4 39 L15 17 Z" /></clipPath></defs>
              <g clip-path="url(#${clipId})">
                <rect class="flask-liq" x="0" y="${liqY}" width="40" height="${liqH}" fill="${p.color}" fill-opacity="0.82" />
                <circle class="flask-bubble b1" cx="15" cy="40" r="2.2" />
                <circle class="flask-bubble b2" cx="24" cy="41" r="1.8" />
                <circle class="flask-bubble b3" cx="20" cy="39" r="2.5" />
              </g>
              <path d="M15 6 H25 V17 L36 39 Q37 44 31 44 H9 Q3 44 4 39 L15 17 Z" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="1.8" />
              <rect x="13" y="3" width="14" height="4" rx="1.5" fill="rgba(255,255,255,0.35)" />
            </svg>
          </div>
          <div>
            <div class="potion-top"><span class="potion-label">${p.label}</span><span class="potion-val">${pct}%</span></div>
            <input type="range" min="0" max="1" step="0.01" value="${val}" />
            <button class="btn tiny pour-btn">Hold to Pour</button>
          </div>
        </div>
      `;

      const slider = card.querySelector('input');
      const valEl = card.querySelector('.potion-val');
      const liq = card.querySelector('.flask-liq');
      const flaskWrap = card.querySelector('.flask-wrap');
      const pourBtn = card.querySelector('.pour-btn');

      const update = (v) => {
        const clamped = Math.max(0, Math.min(1, v));
        state.potions[p.id] = clamped;
        slider.value = clamped;
        valEl.textContent = `${Math.round(clamped * 100)}%`;
        const h = Math.round(clamped * 26);
        liq.setAttribute('height', h);
        liq.setAttribute('y', 44 - h);
        updateCauldron();
        updateLivePotions();
      };
      slider.oninput = () => update(parseFloat(slider.value));

      const startPour = () => {
        stopPourGlobal();
        flaskWrap.classList.add('pouring');
        state.pouringWrap = flaskWrap;
        state.pourTimer = setInterval(() => update(state.potions[p.id] + 0.03), 45);
      };
      pourBtn.onmousedown = startPour;
      pourBtn.ontouchstart = startPour;
      flaskWrap.onmousedown = startPour;
      flaskWrap.ontouchstart = startPour;
      flaskWrap.ondblclick = () => { update(0); toast(`Emptied ${p.label}`); };
      shelf.appendChild(card);
    });
    updateCauldron();
    renderPresets();
  }

  function renderPresets() {
    const list = $('#presets-list');
    list.innerHTML = '';
    (state.catalog.presets || []).forEach((pr) => {
      const b = document.createElement('button');
      b.className = 'btn tiny';
      b.textContent = pr.name;
      b.onclick = () => {
        state.potions = { tape: 0, reverb: 0, grit: 0, muffle: 0, echo: 0, ...pr.potions };
        renderPotions();
        updateLivePotions();
        toast(`Loaded mix "${pr.name}"`);
      };
      list.appendChild(b);
    });
  }

  function applyCatalog(cat) {
    // Precompute lowercase search string once per item
    cat.items.forEach((it) => {
      it._search = `${it.name} ${it.pack} ${it.bucketLabel} ${it.autoTags.join(' ')} ${it.customTags.join(' ')}`.toLowerCase();
    });
    state.catalog = cat;
    state.readOnly = !!cat.readOnly;
    $('#btn-manage-folders')?.classList.toggle('hidden', state.readOnly);
    $('#btn-rescan')?.classList.toggle('hidden', state.readOnly);
    if (state.readOnly) {
      $('#folders-panel')?.classList.add('hidden');
      $('#dock-tag-add')?.classList.add('hidden');
    }
    $('.presets-box .inline-form')?.classList.toggle('hidden', state.readOnly);
    const sel = $('#filter-bucket');
    const prev = sel.value;
    sel.innerHTML = '<option value="">All buckets</option>';
    cat.buckets.forEach((b) => {
      const opt = document.createElement('option');
      opt.value = b.id;
      opt.textContent = `${b.label} (${b.count})`;
      sel.appendChild(opt);
    });
    sel.value = prev;
    renderGarden();
    state.libDirty = true;
    if ($('#view-library').classList.contains('active')) renderLibrary();
    renderFolders();
    renderPresets();
  }

  async function loadCatalog() {
    const res = await fetch('/api/catalog');
    applyCatalog(await res.json());
  }

  // ---- WIRE EVENTS ----
  const savedTheme = localStorage.getItem('sg_theme');
  if (savedTheme) {
    document.documentElement.setAttribute('data-theme', savedTheme);
    $('#theme-select').value = savedTheme;
  }
  $('#theme-select').onchange = (e) => {
    document.documentElement.setAttribute('data-theme', e.target.value);
    localStorage.setItem('sg_theme', e.target.value);
    drawWaveform();
    drawForgeTimeline();
  };

  $$('.tab').forEach((t) => {
    t.onclick = () => {
      $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
      $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${t.dataset.tab}`));
      if (t.dataset.tab === 'library' && state.libDirty) renderLibrary();
      if (t.dataset.tab === 'forge') requestAnimationFrame(() => renderForge());
    };
  });

  window.addEventListener('resize', () => {
    if ($('#view-forge').classList.contains('active')) drawForgeTimeline();
  });

  $('#forge-tab-mixer').onclick = () => {
    $('#forge-tab-mixer').classList.add('active');
    $('#forge-tab-voice').classList.remove('active');
    $('#forge-mixer-panel').classList.remove('hidden');
    $('#forge-voice-panel').classList.add('hidden');
  };
  $('#forge-tab-voice').onclick = () => {
    $('#forge-tab-voice').classList.add('active');
    $('#forge-tab-mixer').classList.remove('active');
    $('#forge-voice-panel').classList.remove('hidden');
    $('#forge-mixer-panel').classList.add('hidden');
  };

  const syncVoiceReadouts = () => {
    $('#voice-pitch-val').textContent = `${$('#voice-pitch').value} Hz`;
    $('#voice-mod-val').textContent = `${$('#voice-mod').value} Hz`;
    $('#voice-speed-val').textContent = `${parseFloat($('#voice-speed').value).toFixed(2)}×`;
  };
  ['#voice-pitch', '#voice-mod', '#voice-speed'].forEach((s) => { $(s).oninput = syncVoiceReadouts; });

  async function buildCurrentVoice() {
    return synthesizeRobotVoiceBuffer(
      $('#voice-text').value.trim() || 'HARBOR HEAT',
      parseFloat($('#voice-pitch').value),
      parseFloat($('#voice-mod').value),
      parseFloat($('#voice-speed').value)
    );
  }

  $('#voice-preview').onclick = async () => {
    const ctx = ensureAudio();
    const buf = await buildCurrentVoice();
    state.voiceBuffer = buf;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = potionRate(state.potions);
    connectPotions(ctx, src, ctx.destination, state.potions, state.reverbIR);
    src.start();
    $('#voice-status').textContent = `Previewed "${$('#voice-text').value.trim()}" (${buf.duration.toFixed(2)}s).`;
  };
  $('#voice-to-forge').onclick = async () => {
    const buf = await buildCurrentVoice();
    addToForge({ id: `voice_${Date.now()}`, name: `Robot: ${($('#voice-text').value.trim() || 'voice').slice(0, 22)}`, bucketLabel: 'Robot Voice' }, buf);
    $('#forge-tab-mixer').click();
  };
  $('#voice-export').onclick = async () => {
    const buf = await buildCurrentVoice();
    const sr = 44100;
    const rate = potionRate(state.potions);
    const tail = state.potions.reverb > 0.05 || state.potions.echo > 0.05 ? 1.4 : 0.1;
    const off = new OfflineAudioContext(2, Math.ceil((buf.duration / rate + tail) * sr), sr);
    const src = off.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    connectPotions(off, src, off.destination, state.potions, buildImpulse(off, 2.2, 2.8));
    src.start();
    const rendered = await off.startRendering();
    const safe = ($('#voice-text').value.trim() || 'robot_voice').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
    const out = await saveWav(bufferToWavBlob(rendered), `voice_${safe}.wav`);
    $('#voice-status').textContent = `Saved ${out.path}`;
    toast('Saved Robot Voice WAV!');
  };

  $('#global-search').oninput = () => {
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      state.libLimit = 120;
      if ($('#global-search').value.trim() && $('#view-garden').classList.contains('active')) {
        $('[data-tab="library"]').click();
      }
      if ($('#view-library').classList.contains('active')) renderLibrary();
      else state.libDirty = true;
    }, 120);
  };
  $('#filter-bucket').onchange = () => { state.libLimit = 120; renderLibrary(); };
  $('#filter-ext').onchange = () => { state.libLimit = 120; renderLibrary(); };
  $('#lib-load-more').onclick = () => { state.libLimit += 120; renderLibrary(); };

  const setGardenMode = (mode) => {
    state.gardenMode = mode;
    $('#garden-mode-buckets').classList.toggle('active', mode === 'buckets');
    $('#garden-mode-tags').classList.toggle('active', mode === 'tags');
    $('#garden-mode-list').classList.toggle('active', mode === 'list');
    renderGarden();
  };
  $('#garden-mode-buckets').onclick = () => setGardenMode('buckets');
  $('#garden-mode-tags').onclick = () => setGardenMode('tags');
  $('#garden-mode-list').onclick = () => setGardenMode('list');
  $('#garden-overview-btn').onclick = resetGardenOverview;
  $('#garden-random-btn').onclick = () => {
    const btn = $('#garden-random-btn');
    btn.classList.remove('rolling');
    void btn.offsetWidth;
    btn.classList.add('rolling');
    const pool = state.catalog.items;
    if (pool.length) selectSound(pool[Math.floor(Math.random() * pool.length)], true, false);
  };
  $('#garden-drawer-close').onclick = () => $('#garden-drawer').classList.add('hidden');

  $('#btn-manage-folders').onclick = () => $('#folders-panel').classList.toggle('hidden');
  $('#btn-add-folder').onclick = () => {
    const val = $('#new-folder-input').value.trim();
    if (val) { $('#new-folder-input').value = ''; manageFolder('add', val); }
  };
  $('#btn-rescan').onclick = async () => {
    toast('Rescanning folders...');
    const res = await fetch('/api/rescan', { method: 'POST' });
    applyCatalog(await res.json());
    toast('Rescan complete');
  };

  $('#dock-play').onclick = playDock;
  $('#dock-stop').onclick = stopDock;
  $('#dock-fade-in').oninput = (e) => { state.fadeIn = parseFloat(e.target.value); drawWaveform(); };
  $('#dock-fade-out').oninput = (e) => { state.fadeOut = parseFloat(e.target.value); drawWaveform(); };
  $('#dock-send-forge').onclick = () => {
    const it = state.catalog.items.find((x) => x.id === state.activeId);
    if (it) addToForge(it);
  };
  $('#dock-export-trim').onclick = exportTrimmed;
  $('#dock-tag-btn').onclick = () => {
    const it = state.catalog.items.find((x) => x.id === state.activeId);
    const val = $('#dock-tag-input').value.trim().toLowerCase();
    if (it && val) { $('#dock-tag-input').value = ''; updateCustomTags(it.id, [...it.customTags, val]); }
  };
  $('#dock-tag-input').onkeydown = (e) => { if (e.key === 'Enter') $('#dock-tag-btn').click(); };

  const wf = $('#waveform-canvas');
  wf.onmousedown = (e) => {
    if (!state.activeId) return;
    const r = wf.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    state.dragTrim = true;
    state.dragAnchor = x;
    state.trimStart = x;
    state.trimEnd = Math.min(1, x + 0.01);
    drawWaveform();
  };
  window.addEventListener('mousemove', (e) => {
    if (!state.dragTrim) return;
    const r = wf.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    state.trimStart = Math.min(state.dragAnchor, x);
    state.trimEnd = Math.max(state.dragAnchor, x);
    if (state.trimEnd - state.trimStart < 0.01) state.trimEnd = Math.min(1, state.trimStart + 0.01);
    drawWaveform();
  });
  window.addEventListener('mouseup', () => { state.dragTrim = false; });

  window.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const inForge = $('#view-forge').classList.contains('active') && !$('#forge-mixer-panel').classList.contains('hidden');

    if (inForge && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redoForge();
      else undoForge();
      return;
    }
    if (inForge && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redoForge();
      return;
    }
    if (inForge && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      state.forgeKnife = !state.forgeKnife;
      $('#forge-knife-btn').classList.toggle('active', state.forgeKnife);
      $('#forge-timeline-canvas').classList.toggle('knife-active', state.forgeKnife);
      toast(state.forgeKnife ? 'Knife tool ON — click a clip to slice' : 'Knife tool OFF');
      return;
    }
    if (inForge && (e.key === 'Delete' || e.key === 'Backspace')) {
      const sel = getSelectedClip();
      if (sel) {
        e.preventDefault();
        pushForgeHistory();
        state.forgeClips = state.forgeClips.filter((c) => c.uid !== sel.uid);
        state.forgeSelectedUid = null;
        renderClipFxPopover(null);
        syncForgeCount();
        renderForge();
        toast(`Removed "${sel.name}"`);
      }
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      if (inForge) {
        if (state.forgePlaying) stopForge();
        else playForge();
      } else {
        if (!dockAudio.paused) stopDock();
        else playDock();
      }
    } else if (e.key === 'l' || e.key === 'L') {
      $('#dock-loop').checked = !$('#dock-loop').checked;
      toast($('#dock-loop').checked ? 'Loop ON' : 'Loop OFF');
    } else if (e.key === 'f' || e.key === 'F') {
      const it = state.catalog.items.find((x) => x.id === state.activeId);
      if (it) addToForge(it);
    } else if (e.key === 'r' || e.key === 'R') {
      if (inForge) {
        const sel = getSelectedClip();
        if (sel) {
          pushForgeHistory();
          sel.reversed = !sel.reversed;
          updateClipBar();
          drawForgeTimeline();
          toast(sel.reversed ? `Reversed "${sel.name}"` : `Restored forward "${sel.name}"`);
          return;
        }
      }
      const pool = getFilteredItems();
      if (pool.length) selectSound(pool[Math.floor(Math.random() * pool.length)], true, false);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const pool = getFilteredItems();
      if (!pool.length) return;
      e.preventDefault();
      const idx = pool.findIndex((x) => x.id === state.activeId);
      const next = e.key === 'ArrowDown' ? (idx + 1) % pool.length : (idx <= 0 ? pool.length - 1 : idx - 1);
      selectSound(pool[next], true, false);
    }
  });

  $('#forge-play').onclick = playForge;
  $('#forge-stop').onclick = stopForge;
  $('#forge-knife-btn').onclick = () => {
    state.forgeKnife = !state.forgeKnife;
    $('#forge-knife-btn').classList.toggle('active', state.forgeKnife);
    $('#forge-timeline-canvas').classList.toggle('knife-active', state.forgeKnife);
    toast(state.forgeKnife ? 'Knife tool ON — click a clip to slice' : 'Knife tool OFF');
  };
  $('#forge-undo-btn').onclick = undoForge;
  $('#forge-redo-btn').onclick = redoForge;
  $('#forge-clear').onclick = () => {
    if (state.forgeClips.length) pushForgeHistory();
    stopForge();
    state.forgeClips = [];
    state.forgeSelectedUid = null;
    state.forgeRange = null;
    renderClipFxPopover(null);
    syncForgeCount();
    renderForge();
  };
  $('#forge-export').onclick = () => exportForge(1);
  $('#forge-variations').onclick = () => exportForge(5);

  // Selected clip bar controls
  $('#clip-vol').oninput = (e) => {
    const c = getSelectedClip();
    if (!c) return;
    c.gain = parseFloat(e.target.value);
    $('#clip-vol-val').textContent = `${Math.round(c.gain * 100)}%`;
    drawForgeTimeline();
  };
  $('#clip-pan').oninput = (e) => {
    const c = getSelectedClip();
    if (!c) return;
    c.pan = parseFloat(e.target.value);
    $('#clip-pan-val').textContent = Math.abs(c.pan) < 0.04 ? 'C' : (c.pan < 0 ? `L${Math.round(-c.pan * 100)}` : `R${Math.round(c.pan * 100)}`);
  };
  $('#clip-pitch').oninput = (e) => {
    const c = getSelectedClip();
    if (!c) return;
    c.pitch = parseFloat(e.target.value);
    $('#clip-pitch-val').textContent = `${c.pitch.toFixed(2)}×`;
    drawForgeTimeline();
  };
  $('#clip-reverse-btn').onclick = () => {
    const c = getSelectedClip();
    if (!c) return;
    pushForgeHistory();
    c.reversed = !c.reversed;
    updateClipBar();
    drawForgeTimeline();
  };
  $('#clip-fx-btn').onclick = () => {
    const c = getSelectedClip();
    if (!c) return;
    if (state.forgePopoverUid === c.uid) renderClipFxPopover(null);
    else renderClipFxPopover(c);
  };
  $('#clip-render-btn').onclick = () => renderClipInPlace(getSelectedClip());
  $('#clip-delete-btn').onclick = () => {
    const c = getSelectedClip();
    if (!c) return;
    pushForgeHistory();
    state.forgeClips = state.forgeClips.filter((x) => x.uid !== c.uid);
    state.forgeSelectedUid = null;
    renderClipFxPopover(null);
    syncForgeCount();
    renderForge();
  };

  $('#potion-test').onclick = () => {
    if ($('#view-forge').classList.contains('active') && state.forgeClips.length) playForge();
    else playDock();
  };
  $('#potion-random').onclick = () => {
    POTION_DEFS.forEach((p) => { state.potions[p.id] = Math.random() < 0.7 ? +(Math.random() * 0.85).toFixed(2) : 0; });
    renderPotions();
    updateLivePotions();
    toast('Rolled new Potion mix!');
  };
  $('#potion-reset').onclick = () => {
    state.potions = { tape: 0, reverb: 0, grit: 0, muffle: 0, echo: 0 };
    renderPotions();
    updateLivePotions();
  };
  $('#preset-save').onclick = async () => {
    const name = $('#preset-name').value.trim();
    if (!name) return;
    const res = await fetch('/api/presets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, potions: state.potions }),
    });
    const data = await res.json();
    if (res.ok) {
      state.catalog.presets = data.presets;
      $('#preset-name').value = '';
      renderPresets();
      toast(`Saved mix "${name}"`);
    }
  };

  renderPotions();
  renderForge();
  loadCatalog();
})();
