// ── The Stoat easter egg ────────────────────────────────────────────────────
// Saying "stoat" in the Support panel's haiku box (submitHaiku, 60-bot-ui.js)
// unlocks the Stoat network. While it downloads, a stoat climbs out of the
// coffee cup, takes the robot off the Custom Bot Builder button for a helmet and
// leaves over it. Any tap, scroll or resize skips the show; a small card reports
// the download either way.
// A jointed body drawn on one overlay canvas: the spine follows a path, so it bends over whatever it crosses.
const StoatEgg = (() => {
  const K = 0.84;                       // overall size
  const LEN = 112, HIP = 60, SHO = 19, STRIDE = 58, N = 56;
  const FUR = '#F4F1EA', SHADE = '#DDD6C8', LINE = '#3A4452', DARK = '#11151C', EYE = '#5CE1E6';
  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const soft = (t) => t * t * (3 - 2 * t);

  function rr(g, x, y, w, h, r) { g.beginPath(); g.roundRect(x, y, w, h, r); }

  // the robot head, centred on 0,0, about 32 across, looking toward +x
  function robot(g, s = 1, look = 2.5) {
    g.save(); g.scale(s, s); g.lineWidth = 1.6; g.strokeStyle = LINE;
    g.beginPath(); g.moveTo(0, -12); g.lineTo(0, -19); g.stroke();
    g.fillStyle = '#FF6B57'; g.beginPath(); g.arc(0, -20, 3, 0, 7); g.fill(); g.stroke();
    g.fillStyle = '#8FA3B8'; rr(g, -18, -4, 6, 10, 2); g.fill(); g.stroke(); rr(g, 12, -4, 6, 10, 2); g.fill(); g.stroke();
    const m = g.createLinearGradient(0, -14, 0, 14); m.addColorStop(0, '#E8EEF5'); m.addColorStop(1, '#9FB0C4');
    g.fillStyle = m; g.beginPath(); g.roundRect(-14, -14, 28, 27, [13, 13, 6, 6]); g.fill(); g.stroke();
    g.fillStyle = '#1B2430'; rr(g, -10 + look, -7, 20 - look, 11, 4); g.fill();
    g.fillStyle = EYE; for (const x of [-4, 5]) { g.beginPath(); g.arc(x + look * 0.6, -1.5, 2.6, 0, 7); g.fill(); }
    g.strokeStyle = '#5C6B7E'; g.lineWidth = 1.2;
    for (const x of [-4, 0, 4]) { g.beginPath(); g.moveTo(x + look, 7); g.lineTo(x + look, 10.5); g.stroke(); }
    g.restore();
  }

  // ---- paths: a run of points the nose follows; h is how far the spine rides above it ----
  function Path(x, y, h = 0) {
    const pts = [{ x, y, h, s: 0 }];
    const add = (nx, ny, nh) => { const p = pts[pts.length - 1]; pts.push({ x: nx, y: ny, h: nh, s: p.s + Math.hypot(nx - p.x, ny - p.y) }); };
    return {
      get len() { return pts[pts.length - 1].s; },
      line(nx, ny, nh = h) { const a = pts[pts.length - 1]; for (let i = 1; i <= 20; i++) add(lerp(a.x, nx, i / 20), lerp(a.y, ny, i / 20), lerp(a.h, nh, i / 20)); return this; },
      curve(c1x, c1y, c2x, c2y, nx, ny, nh = h) {
        const a = pts[pts.length - 1];
        for (let i = 1; i <= 40; i++) {
          const t = i / 40, u = 1 - t;
          add(u * u * u * a.x + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * nx,
              u * u * u * a.y + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * ny, lerp(a.h, nh, t));
        }
        return this;
      },
      at(s) {
        let i = 1; while (i < pts.length - 1 && pts[i].s < s) i++;
        const a = pts[i - 1], b = pts[i], d = b.s - a.s || 1, t = (s - a.s) / d;   // runs straight on past either end
        const tx = (b.x - a.x) / d, ty = (b.y - a.y) / d;
        return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, h: lerp(a.h, b.h, clamp(t)), tx, ty };
      },
    };
  }
  const upOf = (p, dir) => dir > 0 ? { x: p.ty, y: -p.tx } : { x: -p.ty, y: p.tx };

  // ---- poses ----
  const radius = (d) => {
    const R = [[0, 7.5], [10, 6.8], [20, 9], [32, 10.5], [44, 9.6], [58, 11], [68, 8], [75, 4.2], [90, 4.8], [104, 4.2], [112, 1.2]];
    let i = 1; while (i < R.length - 1 && R[i][0] < d) i++;
    return lerp(R[i - 1][1], R[i][1], clamp((d - R[i - 1][0]) / (R[i][0] - R[i - 1][0]))) * K;
  };

  function running(st) {
    const { path, S, dir, move, air, time } = st;
    const u = S / (STRIDE * K), gather = (0.5 - 0.5 * Math.cos(2 * Math.PI * (u + 0.12))) * move * (1 - air);
    const squeeze = lerp(1.0, 0.76, gather) * (1 + air * 0.04);
    const spine = [];
    for (let i = 0; i < N; i++) {
      const d = i / (N - 1) * LEN;
      const body = Math.min(d, 72), tail = Math.max(0, d - 72);
      const p = path.at(S - (body * squeeze + tail) * K), n = upOf(p, dir);
      let lift = p.h + Math.sin(Math.PI * clamp((d - 12) / 60)) * (gather * 19 + air * 11 * Math.cos(Math.PI * clamp(st.flight))) * K;
      lift += tail * (0.28 + gather * 0.2) * K + Math.sin(time / 230 - tail / 14) * tail * 0.07 * K;
      spine.push({ x: p.x + n.x * lift, y: p.y + n.y * lift, d });
    }
    const paw = (d0, shift, far) => {
      const C = STRIDE * K, v = u + shift, k = Math.floor(v), f = v - k;
      const plant = (j) => (j - shift) * C + C * 0.25 - d0 * K;
      const t = clamp((f - 0.5) / 0.5);
      let s = lerp(plant(k), plant(k + 1), soft(t)), raise = Math.sin(Math.PI * t) * 9 * K;
      s = lerp(S - d0 * K * squeeze, s, move); raise *= move;
      const p = path.at(s), n = upOf(p, dir);
      let x = p.x + n.x * (raise + 2 * K), y = p.y + n.y * (raise + 2 * K);
      if (air > 0) {                                   // stretched: forepaws reach, hind paws trail
        const q = path.at(S - (d0 + (d0 < 40 ? -11 : 12)) * K), m = upOf(q, dir), h = q.h + 3 * K;
        x = lerp(x, q.x + m.x * h, air); y = lerp(y, q.y + m.y * h, air);
      }
      return { x, y, fore: d0 < 40, at: d0 < 40 ? SHO : HIP, far };
    };
    const p0 = path.at(S);
    return {
      spine,
      paws: [paw(SHO - 4, 0.07, true), paw(HIP - 6, 0.57, true), paw(SHO + 2, 0, false), paw(HIP + 1, 0.5, false)],
      head: { x: spine[0].x, y: spine[0].y, ang: Math.atan2(p0.ty, p0.tx), fy: dir, sx: 1 },
      dir,
    };
  }

  // reared up on its haunches with the hips at (x, floor)
  function sitting(st, x, floor) {
    const dir = st.dir, f = (v) => x + v * dir * K, g = (v) => floor - v * K * (v > 12 ? 1 + st.reach * 0.22 : 1);
    const breathe = Math.sin(st.time / 420) * 0.8;
    const key = [[0, 13, 66], [14, 3, 55], [32, 4, 38], [48, 0, 23], [60, -6, 11], [72, -17, 6], [90, -34, 6], [102, -44, 11], [112, -48, 20]];
    const spine = [];
    for (let i = 0; i < N; i++) {
      const d = i / (N - 1) * LEN;
      let j = 1; while (j < key.length - 1 && key[j][0] < d) j++;
      const p0 = key[Math.max(0, j - 2)], p1 = key[j - 1], p2 = key[j], p3 = key[Math.min(key.length - 1, j + 1)];
      const t = clamp((d - p1[0]) / (p2[0] - p1[0]));
      const cr = (c) => 0.5 * (2 * p1[c] + (p2[c] - p0[c]) * t + (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t * t + (3 * p1[c] - p0[c] - 3 * p2[c] + p3[c]) * t * t * t);
      spine.push({ x: f(cr(1)), y: g(cr(2) + (d < 30 ? breathe : 0)), d });
    }
    const hand = (dx, dy, far) => {
      const rest = { x: f(16 + dx), y: g(36 + dy) };
      if (st.hold) { rest.x = lerp(rest.x, st.hold.x + dx, st.reach); rest.y = lerp(rest.y, st.hold.y + dy, st.reach); }
      return { ...rest, fore: true, at: SHO, far };
    };
    return {
      spine,
      paws: [hand(-3, 2, true), { x: f(-1), y: g(2), at: HIP, far: true }, hand(3, 0, false), { x: f(5), y: g(2), at: HIP }],
      head: { x: spine[0].x, y: spine[0].y, ang: dir > 0 ? 0 : Math.PI, fy: dir, sx: 1 },
      dir,
    };
  }

  function mix(a, b, t) {
    const pt = (p, q) => ({ ...q, x: lerp(p.x, q.x, t), y: lerp(p.y, q.y, t) });
    return { spine: a.spine.map((p, i) => pt(p, b.spine[i])), paws: a.paws.map((p, i) => pt(p, b.paws[i])), head: pt(a.head, b.head), dir: t < 0.5 ? a.dir : b.dir };
  }

  // ---- drawing ----
  const along = (spine, d) => spine[Math.round(clamp(d / LEN) * (N - 1))];
  function leg(g, pose, paw) {
    const a = along(pose.spine, paw.at), dir = pose.dir;
    const L = 10 * K, dx = paw.x - a.x, dy = paw.y - a.y, dist = Math.hypot(dx, dy) || 1;
    const reach = Math.min(dist, L * 2 - 0.5), ex = a.x + dx / dist * Math.max(reach, dist - 7 * K), ey = a.y + dy / dist * Math.max(reach, dist - 7 * K);
    const bend = Math.sqrt(Math.max(0, L * L - reach * reach / 4)) * (paw.fore ? 1 : -1) * dir;
    const kx = (a.x + ex) / 2 - dy / dist * bend, ky = (a.y + ey) / 2 + dx / dist * bend;
    const fill = paw.far ? SHADE : FUR;
    g.lineCap = g.lineJoin = 'round';
    for (const [w, c] of [[2.4, LINE], [0, fill]]) {
      g.strokeStyle = c;
      g.lineWidth = (paw.fore ? 6.5 : 8) * K + w; g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(kx, ky); g.stroke();
      g.lineWidth = 5 * K + w; g.beginPath(); g.moveTo(kx, ky); g.lineTo(ex, ey); g.stroke();
      g.lineWidth = 4.2 * K + w; g.beginPath(); g.moveTo(ex, ey); g.lineTo(ex + dir * 5 * K, ey + 0.5); g.stroke();
    }
  }

  function outline(spine) {
    const top = [], bot = [];
    spine.forEach((p, i) => {
      const a = spine[Math.max(0, i - 2)], b = spine[Math.min(N - 1, i + 2)];
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1, nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len, r = radius(p.d);
      top.push({ x: p.x + nx * r, y: p.y + ny * r }); bot.push({ x: p.x - nx * r, y: p.y - ny * r });
    });
    return [top, bot];
  }

  function body(g, pose) {
    const [top, bot] = outline(pose.spine);
    const trace = () => { g.beginPath(); top.forEach((p, i) => i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)); for (let i = N - 1; i >= 0; i--) g.lineTo(bot[i].x, bot[i].y); g.closePath(); };
    g.lineJoin = 'round'; trace(); g.strokeStyle = LINE; g.lineWidth = 2.6; g.stroke();
    g.fillStyle = FUR; g.fill();
    // round joints stop tight bends folding the outline
    for (let i = 0; i < N; i += 2) { g.beginPath(); g.arc(pose.spine[i].x, pose.spine[i].y, Math.max(0, radius(pose.spine[i].d) - 0.6), 0, 7); g.fill(); }
    // shading along the back
    const back = pose.dir > 0 ? bot : top;
    g.save(); trace(); g.clip(); g.strokeStyle = SHADE; g.globalAlpha = 0.75; g.lineWidth = 8 * K; g.lineCap = 'round'; g.beginPath();
    back.slice(6, 40).forEach((p, i) => i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)); g.stroke(); g.restore();
    // black tail tip
    const from = Math.round((N - 1) * 93 / LEN);
    g.fillStyle = DARK; g.beginPath();
    for (let i = from; i < N; i++) i > from ? g.lineTo(top[i].x, top[i].y) : g.moveTo(top[i].x, top[i].y);
    for (let i = N - 1; i >= from; i--) g.lineTo(bot[i].x, bot[i].y);
    g.closePath(); g.fill(); g.strokeStyle = DARK; g.lineWidth = 2; g.stroke();
  }

  // head-on, for when it stops and looks straight out of the screen
  function frontHead(g, st, h) {
    const q = st.sniff * Math.sin(st.time / 26);
    g.save(); g.translate(h.x, h.y - 4 * K); g.rotate(st.cock); g.scale(K * (1 + Math.abs(st.glance) * 0.12), K);
    g.strokeStyle = LINE; g.lineWidth = 1.6; g.fillStyle = FUR;
    for (const x of [-11, 11]) {
      g.fillStyle = FUR; g.beginPath(); g.ellipse(x, -9 - st.twitch * (x > 0 ? 2 : 0), 4.6, 5.6, x / 30, 0, 7); g.fill(); g.stroke();
      g.fillStyle = '#D9B8AE'; g.beginPath(); g.ellipse(x, -8.4 - st.twitch * (x > 0 ? 2 : 0), 2.2, 3.2, x / 30, 0, 7); g.fill();
    }
    g.fillStyle = FUR; g.beginPath(); g.moveTo(0, -11);
    g.bezierCurveTo(9, -11, 15, -4, 13, 3); g.bezierCurveTo(11, 9, 6, 13, 0, 13);
    g.bezierCurveTo(-6, 13, -11, 9, -13, 3); g.bezierCurveTo(-15, -4, -9, -11, 0, -11); g.fill(); g.stroke();
    for (const x of [-6, 6]) {
      g.fillStyle = 'rgba(92,225,230,.28)'; g.beginPath(); g.arc(x, -1.5, 4.6, 0, 7); g.fill();
      if (st.blink) { g.strokeStyle = DARK; g.beginPath(); g.moveTo(x - 2.6, -1.5); g.quadraticCurveTo(x, 0.3, x + 2.6, -1.5); g.stroke(); continue; }
      g.fillStyle = DARK; g.beginPath(); g.arc(x, -1.5, 3, 0, 7); g.fill();
      g.fillStyle = EYE; g.beginPath(); g.arc(x + st.gaze, -1.5, 1.7, 0, 7); g.fill();
      g.fillStyle = '#fff'; g.beginPath(); g.arc(x - 0.8 + st.gaze, -2.5, 0.8, 0, 7); g.fill();
    }
    g.fillStyle = DARK; g.beginPath(); g.ellipse(0, 6.5 + q * 0.9, 3, 2.3, 0, 0, 7); g.fill();
    g.strokeStyle = LINE; g.lineWidth = 0.9; g.beginPath(); g.moveTo(0, 8.5 + q); g.lineTo(0, 10); g.moveTo(-3.4, 10.8); g.quadraticCurveTo(-1.5, 11.6, 0, 10); g.quadraticCurveTo(1.5, 11.6, 3.4, 10.8); g.stroke();
    g.strokeStyle = '#8B93A0'; g.lineWidth = 0.7;
    for (const side of [-1, 1]) for (const [x, y] of [[20, 3], [21, 8], [18, 12]]) {
      g.beginPath(); g.moveTo(side * 5, 7.5); g.quadraticCurveTo(side * 12, 6, side * x, y + q * 2); g.stroke();
    }
    g.restore();
  }

  function head(g, st, h) {
    if (st.look >= 1 && Math.abs(st.glance) < 0.5 && !st.worn) return frontHead(g, st, h);
    const inside = st.worn && st.fit >= 0.99 && st.peek < 0.02;    // nothing of the head left showing
    const q = st.sniff * Math.sin(st.time / 26), lift = q * 1.5, reachOut = st.sniff * 1.5 + q * 0.6;
    g.save(); g.translate(h.x, h.y);
    g.rotate(h.ang + (st.nod + st.cock + q * 0.035) * h.fy * (Math.sign(h.sx) || 1)); g.scale(h.sx * K, h.fy * K);
    if (!inside) {
      const ear = (x, y, a) => {
        g.save(); g.translate(x, y); g.rotate(a);
        g.fillStyle = FUR; g.strokeStyle = LINE; g.lineWidth = 1.5; g.beginPath(); g.ellipse(0, 0, 4, 5, 0, 0, 7); g.fill(); g.stroke();
        g.fillStyle = '#D9B8AE'; g.beginPath(); g.ellipse(0.4, 0.6, 1.9, 2.8, 0, 0, 7); g.fill(); g.restore();
      };
      const swivel = -0.35 + st.ears;
      ear(6, -10.5 - st.twitch * 2, swivel + st.twitch * 0.3);
      const nx = 27 + reachOut, ny = 2 - lift;
      g.beginPath(); g.moveTo(-6, -7.5);
      g.bezierCurveTo(1, -13, 11, -11, 17, -6); g.bezierCurveTo(21, -3 - lift * 0.5, nx - 2, ny - 3, nx, ny);
      g.bezierCurveTo(nx, ny + 4, nx - 5, ny + 5, 17, 6.5); g.bezierCurveTo(10, 10, 1, 10, -6, 7.5);
      g.strokeStyle = LINE; g.lineWidth = 1.7; g.stroke(); g.fillStyle = FUR; g.fill();
      ear(0, -11 - st.twitch, swivel);
      if (st.mouth > 0.02) {                          // jaw drops: a little gape
        g.fillStyle = '#7A3B3B'; g.beginPath(); g.moveTo(25, 5 - lift); g.lineTo(13, 5.5); g.lineTo(23, 6 + st.mouth * 7); g.closePath(); g.fill();
        g.strokeStyle = LINE; g.lineWidth = 1.2; g.beginPath(); g.moveTo(13, 5.5); g.quadraticCurveTo(18, 8 + st.mouth * 6, 23, 6 + st.mouth * 7); g.stroke();
      }
      g.fillStyle = DARK; g.beginPath(); g.ellipse(nx - 1, ny - 0.2, 2.4 + q * 0.5, 2.1 + q * 0.5, 0, 0, 7); g.fill();
      g.strokeStyle = '#8B93A0'; g.lineWidth = 0.7;
      for (const [x, y] of [[30, -2], [31, 3], [29, 8]]) {
        const fan = q * (y - 3) * 0.45 - st.sniff * 1.5;
        g.beginPath(); g.moveTo(20, 3 - lift * 0.5); g.quadraticCurveTo(25, 2 - lift, x + reachOut + fan * 0.4, y + fan); g.stroke();
      }
      g.strokeStyle = LINE; g.lineWidth = 1; g.beginPath(); g.moveTo(nx - 3, ny + 3.4); g.quadraticCurveTo(19, 7.4, 15, 5.4); g.stroke();
      g.fillStyle = 'rgba(92,225,230,.28)'; g.beginPath(); g.arc(12, -2.5, 5.6, 0, 7); g.fill();
      const wide = 1 + st.wide * 0.3;
      if (st.blink) { g.strokeStyle = DARK; g.lineWidth = 1.6; g.beginPath(); g.moveTo(9, -2.5); g.quadraticCurveTo(12, -0.5, 15, -2.5); g.stroke(); }
      else {
        g.fillStyle = DARK; g.beginPath(); g.ellipse(12, -2.5, 3.4 * wide, 3.4 * wide * (1 - st.sniff * 0.3), 0, 0, 7); g.fill();
        g.fillStyle = EYE; g.beginPath(); g.arc(12.3 + st.gaze, -2.5, 2, 0, 7); g.fill();
        g.fillStyle = '#fff'; g.beginPath(); g.arc(11.4 + st.gaze, -3.6, 0.9, 0, 7); g.fill();
      }
    }
    if (st.worn) {            // perched with the nose out until it is shoved home
      const f = st.fit;
      g.save(); g.translate(lerp(3, 11, f), lerp(-11, -2, f) - st.peek * 10); g.rotate(lerp(-0.32, 0, f) - st.peek * 0.35 + st.wobble); robot(g, 1.3); g.restore();
    }
    g.restore();
  }

  // ---- the show ----
  function stage() {
    const cv = document.createElement('canvas'), dpr = window.devicePixelRatio || 1;
    cv.className = 'stoat';
    cv.style.cssText = `position:fixed;left:0;top:0;width:${innerWidth}px;height:${innerHeight}px;pointer-events:none;z-index:5000;display:block;border:0;`;
    cv.width = innerWidth * dpr; cv.height = innerHeight * dpr;
    document.body.appendChild(cv);
    const g = cv.getContext('2d');
    const st = { time: 0, S: 0, dir: -1, move: 0, air: 0, flight: 0, sit: 0, sitAt: null, hold: null, reach: 0, path: null,
      look: 0, glance: 1, nod: 0, twitch: 0, blink: false, worn: false, fit: 0, peek: 0, sniff: 0, cock: 0, ears: 0, gaze: 0, mouth: 0, wide: 0, crane: { x: 0, y: 0 }, wobble: 0, clipY: null, loose: null, stars: null, show: true };
    let live = true;
    function draw() {
      g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, innerWidth, innerHeight);
      if (st.show && st.path) {
        g.save();
        if (st.clipY != null) { g.beginPath(); g.rect(0, 0, innerWidth, st.clipY); g.clip(); }
        let pose = running(st);
        if (st.sit > 0) pose = mix(pose, sitting(st, st.sitAt.x, st.sitAt.y), soft(st.sit));
        if (st.look > 0) {                            // head level, glancing either way
          const h = pose.head;
          pose.head = st.look >= 1 ? { x: h.x, y: h.y, ang: 0, fy: 1, sx: st.glance } : { ...h, ang: h.ang + Math.atan2(Math.sin((st.dir > 0 ? 0 : Math.PI) - h.ang), Math.cos((st.dir > 0 ? 0 : Math.PI) - h.ang)) * st.look };
        }
        const bob = Math.sin(st.S / (STRIDE * K) * 6.283 + 1) * 1.8 * st.move * (1 - st.air);
        const cx = st.crane.x, cy = st.crane.y + bob;
        pose.spine.forEach((p) => { const w = clamp(1 - p.d / 30); p.x += cx * w * w; p.y += cy * w * w; });
        pose.head.x += cx; pose.head.y += cy;
        pose.paws.filter((p) => p.far).forEach((p) => leg(g, pose, p));
        body(g, pose);
        pose.paws.filter((p) => !p.far && !p.fore).forEach((p) => leg(g, pose, p));
        const holding = st.sit > 0.5 && st.reach > 0;
        if (!holding) pose.paws.filter((p) => !p.far && p.fore).forEach((p) => leg(g, pose, p));
        head(g, st, pose.head);
        if (st.loose) { g.save(); g.translate(st.loose.x, st.loose.y); g.rotate(st.loose.a || 0); robot(g, st.loose.s, 0); g.restore(); }
        if (holding) pose.paws.filter((p) => !p.far && p.fore).forEach((p) => leg(g, pose, p));
        if (st.stars != null) {
          const h = pose.head;
          for (let i = 0; i < 3; i++) {
            const a = st.time / 160 + i * 2.1;
            g.save(); g.translate(h.x + Math.cos(a) * 20 + st.dir * 6, h.y - 24 + Math.sin(a) * 6); g.rotate(a);
            g.fillStyle = '#FFD45E'; g.beginPath();
            for (let k = 0; k < 10; k++) { const r = k % 2 ? 2 : 4.8, t = k * Math.PI / 5; g.lineTo(Math.cos(t) * r, Math.sin(t) * r); }
            g.closePath(); g.fill(); g.restore();
          }
        }
        g.restore();
      }
    }
    let next = 2200;
    const frame = (now) => {
      if (!live) return;
      st.time = now;
      st.blink = (now % 2900) < 110;
      st.ears = Math.sin(now / 610) * 0.14 + Math.sin(now / 233) * 0.06;
      st.gaze = Math.round(Math.sin(now / 470)) * 0.7;
      st.twitch = (now % 1700) < 130 ? 1 : 0;
      draw(); requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    return { st, done: () => { live = false; cv.remove(); } };
  }

  const SPEED = 2;                      // every timing below is written at half this pace
  const SKIPPED = {};
  let run = 0;                           // a skip moves this on, and every tween of the old show gives up
  function tween(ms, fn) {
    ms /= SPEED;
    const mine = run;
    return new Promise((done, fail) => {
      const t0 = performance.now();
      const step = (now) => {
        if (mine !== run) return fail(SKIPPED);
        const t = clamp((now - t0) / ms); fn(t); if (t < 1) requestAnimationFrame(step); else done();
      };
      requestAnimationFrame(step);
    });
  }
  const wait = (ms) => tween(ms, () => {});

  // move the nose along the path, easing the gait in and out
  function travel(st, to, ms, { ease = soft, gait = 1, air = 0 } = {}) {
    const from = st.S;
    return tween(ms, (t) => {
      st.S = lerp(from, to, ease(t));
      const env = clamp(Math.min(t, 1 - t) / 0.18);
      st.move = gait * env; st.flight = t; st.air = air * Math.sin(Math.PI * clamp((t - 0.06) / 0.86)) ** 0.5 || 0;
    });
  }
  const turn = (st, to, ms = 240) => { const from = st.glance; return tween(ms, (t) => { st.glance = lerp(from, to, soft(t)); }); };
  // move the head: nod (+ is nose down), cock, neck offset
  function aim(st, { nod = st.nod, cock = st.cock, x = st.crane.x, y = st.crane.y, mouth = st.mouth, wide = st.wide }, ms = 220) {
    const a = { nod: st.nod, cock: st.cock, x: st.crane.x, y: st.crane.y, mouth: st.mouth, wide: st.wide };
    return tween(ms, (t) => { const k = soft(t);
      st.nod = lerp(a.nod, nod, k); st.cock = lerp(a.cock, cock, k); st.crane = { x: lerp(a.x, x, k), y: lerp(a.y, y, k) };
      st.mouth = lerp(a.mouth, mouth, k); st.wide = lerp(a.wide, wide, k); });
  }
  // a burst of quick sniffs
  const sniff = (st, ms) => tween(ms, (t) => { st.sniff = Math.min(1, Math.min(t, 1 - t) * 6); });
  const rest = (st, ms = 200) => aim(st, { nod: 0, cock: 0, x: 0, y: 0, mouth: 0, wide: 0 }, ms);
  const hop = (el, cls) => { el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); };

  // up out of the cup, and a furtive look each way
  async function emerge(st, cx, rim) {
    st.clipY = rim;
    st.S = st.path.len0 - 46; st.look = 1; st.glance = st.dir;
    await tween(650, (t) => { st.S = st.path.len0 - 46 + 58 * soft(t); });     // just the head
    await sniff(st, 420);
    await aim(st, { nod: -0.6, x: 0, y: -9 }, 260); await sniff(st, 520);          // nose to the air
    await rest(st);
    await turn(st, -st.dir); await aim(st, { nod: 0.1, x: -st.dir * 5, y: 1 }); await sniff(st, 380);
    await aim(st, { nod: -0.28, y: -5 }, 180); await sniff(st, 240);
    await rest(st);
    await turn(st, 0, 160); await aim(st, { cock: 0.22, y: -3 }, 180); await wait(420);   // stares at you
    await aim(st, { cock: -0.18 }, 200); await sniff(st, 330);
    await rest(st, 140);
    await turn(st, st.dir, 160); await aim(st, { nod: 0.55, x: st.dir * 7, y: 6 }, 300); await sniff(st, 520);   // checks the rim
    await rest(st);
    await tween(420, (t) => { st.S = st.path.len0 + 12 + 24 * soft(t); st.nod = -0.15 * Math.sin(Math.PI * t); });
    await wait(150);
    await tween(160, (t) => { st.look = 1 - t; });
  }

  // cup, button and the robot's own span on it; reveal() uncovers the button
  async function show({ cup, button, icon }, reveal) {
    const c = cup.getBoundingClientRect();
    const rim = c.top + c.height * 0.22, cx = c.left + c.width * 0.42;
    const { st, done } = stage();
    endShow = done;
    st.dir = -1;
    const H = 17 * K;                                             // spine height when walking
    const inCup = () => { const p = Path(cx, rim + 200).line(cx, rim - 8); p.len0 = p.len; return p; };
    let b, i;

    // helmet: leap down to below the bar, rear up, take the robot, wear it, bonk, go over
    const p = st.path = inCup();
    await emerge(st, cx, rim);
    reveal();                                                     // the button, wherever it is now
    b = button.getBoundingClientRect(); i = icon.getBoundingClientRect();
    const ix = i.left + i.width / 2, iy = i.top + i.height / 2;
    const floor = b.bottom + 56, seat = ix + 22;                  // sits right of the robot, facing it
    p.curve(cx, rim - 70, seat + 80, floor - 40, seat - 16, floor, H);
    await travel(st, p.len, 800, { air: 1, ease: (t) => t, gait: 0 });
    st.clipY = null;
    st.sitAt = { x: seat + 2, y: floor };
    await tween(450, (t) => { st.sit = t; });
    await wait(350);
    await aim(st, { nod: -0.4, x: -6, y: -3 }, 260); await sniff(st, 650);           // sniffs the robot first
    await aim(st, { nod: -0.15, x: 2, y: 0, cock: 0.25 }, 220); await wait(250);
    await aim(st, { nod: -0.35, x: 0, cock: 0, wide: 1 }, 200);
    // forepaws up to the robot, tug it off the bar, lift it high
    st.hold = { x: ix + 8, y: iy + 8 };
    await tween(450, (t) => { st.reach = soft(t); });
    icon.style.visibility = 'hidden';
    st.loose = { x: ix, y: iy, s: i.width / 32 * 0.95, a: 0 };
    await tween(300, (t) => { st.loose.a = Math.sin(t * 19) * 0.14; st.loose.y = iy + t * 5; st.hold.y = st.loose.y + 8; });
    const head0 = { x: seat + 2 - 13 * K, y: floor - 66 * K * 1.22 };    // the head joint while stretched up
    const over = { x: head0.x - 5, y: head0.y - 24 }, on = { x: head0.x - 3 * K, y: head0.y - 11 * K };
    const carry = (to, ms, ease = soft) => { const a = { ...st.loose }; return tween(ms, (t) => {
      const k = ease(t); st.loose.x = lerp(a.x, to.x, k); st.loose.y = lerp(a.y, to.y, k); st.loose.s = lerp(a.s, to.s ?? a.s, k); st.loose.a = lerp(a.a, to.a ?? 0, k);
      st.hold = { x: st.loose.x + 5, y: st.loose.y + 12 };
    }); };
    await carry({ ...over, s: 1.3 * K }, 500);
    await aim(st, { nod: -0.05, wide: 0 }, 200);
    await carry({ ...on, a: 0.32 }, 300, (t) => t * t);
    st.loose = null; st.worn = true; st.fit = 0;                 // on... but the nose is still sticking out
    st.hold = { x: on.x + 2, y: on.y - 2 };
    await wait(350);
    await sniff(st, 550);                                         // the nose twitches out there
    const tug = (ms, depth) => tween(ms, (t) => { const k = Math.sin(Math.PI * t); st.fit = depth * k; st.nod = 0.3 * k; st.hold.y = on.y - 2 + 7 * k; st.wobble = Math.sin(t * 12) * 0.08; });
    await tug(300, 0.35); await wait(160);
    await tug(340, 0.6); await wait(380);                          // still stuck
    await tween(520, (t) => { st.wobble = Math.sin(t * 26) * 0.22; st.crane = { x: Math.sin(t * 19) * 3, y: 0 }; });
    st.crane = { x: 0, y: 0 }; st.wobble = 0;
    await aim(st, { nod: -0.25, y: -4 }, 220); await wait(120);    // one big breath
    await tween(170, (t) => { const k = t * t; st.fit = k; st.nod = lerp(-0.25, 0.2, k); st.crane = { x: 0, y: lerp(-4, 3, k) }; st.hold.y = on.y - 2 + 9 * k; });   // POP
    st.fit = 1; st.hold = null; st.reach = 0;
    await tween(520, (t) => { st.wobble = Math.sin(t * 22) * 0.3 * (1 - t); st.nod = Math.sin(Math.PI * clamp(t * 3)) * 0.22; });
    await rest(st);
    await wait(350);

    // first go: drop to all fours, jump blind, straight into the underside of the bar
    const hitX = seat - 74;
    const back = b.left + b.width * 0.8;
    const q = Path(back + 120, floor, H).line(seat - 16, floor);
    const start = q.len;
    q.line(seat - 34, floor).curve(seat - 56, floor, hitX + 6, floor - 14, hitX, b.bottom + 20, H * 0.25);
    st.path = q; st.S = start;
    await tween(380, (t) => { st.sit = 1 - t; });
    await wait(250);
    await travel(st, q.len, 520, { air: 0.8, ease: (t) => t * t, gait: 0.3 });
    hop(button, 'stoat-bonk');
    st.stars = 0;
    const peak = q.len;
    await tween(330, (t) => { st.S = lerp(peak, start + 6, soft(t)); st.air = 0.8 * (1 - t); st.wobble = Math.sin(t * 25) * 0.35 * (1 - t); st.nod = 0.35 * Math.sin(Math.PI * t); });
    await wait(900);                                              // seeing stars
    await tween(450, (t) => { st.nod = Math.sin(t * 20) * 0.22 * (1 - t); st.wobble = Math.sin(t * 20 + 1) * 0.16 * (1 - t); });
    st.stars = null;
    await tween(260, (t) => { st.peek = soft(t); });              // tips the helmet up for a look
    await tween(200, (t) => { st.nod = -0.4 * t; });
    await sniff(st, 380); await turn(st, st.dir); await wait(250);
    await tween(200, (t) => { st.nod = -0.4 * (1 - t); });

    // backs up for a run, still half blind
    const from = st.S, to = from - (back - q.at(from).x);
    await tween(900, (t) => { st.S = lerp(from, to, soft(t)); st.move = 0.6 * clamp(Math.min(t, 1 - t) / 0.18); st.wobble = Math.sin(t * 16) * 0.09 * (1 - t); });
    await wait(200);

    // second go: a proper leap, up and over, along the bar, and down behind
    const top = b.top + 1, x0 = st.path.at(st.S).x;
    const land = x0 - 95, lx = b.left + b.width * 0.17;
    const r = Path(x0 + 200, floor, H).line(x0, floor);
    const s0 = r.len;
    r.curve(x0 - 30, floor - 55, land + 85, top - 55, land, top, H);
    const landed = r.len;
    r.line(lx, top, H);
    const stop = r.len;
    r.curve(lx - 30, top, lx - 34, top + 22, lx - 34, top + 60, H).line(lx - 34, top + 280, H);
    st.path = r; st.S = s0;
    await tween(240, (t) => { st.nod = 0.25 * Math.sin(Math.PI * t); st.peek = 1 - t; });   // crouch, helmet drops
    await travel(st, landed + 4, 760, { air: 1, ease: (t) => t, gait: 0 });
    hop(button, 'stoat-bump');
    tween(500, (t) => { st.wobble = Math.sin(t * 20) * 0.22 * (1 - t); });
    tween(900, (t) => { st.wobble = Math.sin(t * 18) * 0.1 * (1 - t); });
    await travel(st, stop, 900, { ease: (t) => t });
    await wait(250);
    st.clipY = top + 3;
    await travel(st, r.len, 1300, { ease: (t) => t * t * 0.5 + t * 0.5 });
    hop(button, 'stoat-bump');
    await wait(900);
  }
  let endShow = null;

  // The robot emoji differs on every device: for the show the button wears the drawn one.
  function drawnRobot(icon) {
    const was = icon.textContent, cv = document.createElement('canvas'), d = window.devicePixelRatio || 1;
    cv.width = 24 * d; cv.height = 26 * d;
    cv.style.cssText = 'display:inline-block;border:0;width:24px;height:26px;vertical-align:middle;margin:-7px 0;';   // over the board's canvas{}
    const g = cv.getContext('2d'); g.scale(d, d); g.translate(12, 15); robot(g, 0.66, 0);
    icon.textContent = ''; icon.appendChild(cv);
    return () => { icon.style.visibility = ''; icon.textContent = was; };
  }

  async function play(els, reveal) {
    if (endShow) skip();
    const mine = run, restore = drawnRobot(els.icon);
    const events = ['pointerdown', 'wheel', 'keydown', 'resize'];
    events.forEach((e) => window.addEventListener(e, skip, true));
    try { await show(els, reveal); }
    catch (e) { if (e !== SKIPPED) console.warn('Stoat show:', e); }
    finally {
      events.forEach((e) => window.removeEventListener(e, skip, true));
      if (mine === run && endShow) { endShow(); endShow = null; }
      restore();
      reveal();
    }
  }
  function skip() { run++; if (endShow) { endShow(); endShow = null; } }

  // ---- the download, in a small card at the foot of the screen ----
  function progressCard() {
    const old = document.getElementById('stoatCard');
    if (old) old.remove();
    const card = document.createElement('div');
    card.id = 'stoatCard';
    card.innerHTML = '<button type="button" class="stoat-x" aria-label="Close">\u2715</button><div class="stoat-say" role="status"></div><div class="stoat-bar"><i></i></div>';
    document.body.appendChild(card);
    const say = card.querySelector('.stoat-say'), bar = card.querySelector('.stoat-bar i');
    let shown = '', timer = 0;
    const close = () => { clearInterval(timer); card.remove(); };
    card.querySelector('.stoat-x').onclick = close;
    const tick = () => {
      const pct = Math.max(0, Math.min(100, Math.round(_stoat.progress || 0)));
      const state = _stoat.ready ? 'ready' : _stoat.status === 'error' ? 'error' : pct >= 100 ? 'starting' : 'downloading';
      const text = state === 'ready' ? 'Stoat is ready. It is now your bot\u2019s model. <a href="/variants">Play variants</a>'
        : state === 'error' ? 'Stoat did not download. <button type="button" class="stoat-retry">Retry</button>'
        : state === 'starting' ? 'Waking Stoat\u2026'
        : 'Downloading Stoat (11 MB)\u2026 ' + pct + '%';
      bar.style.width = (state === 'ready' || state === 'starting' ? 100 : pct) + '%';
      card.className = 'stoat-' + state;
      if (text === shown) return;
      shown = text; say.innerHTML = text;
      const retry = say.querySelector('.stoat-retry');
      if (retry) retry.onclick = () => { _stoat.status = 'no-cache'; stoatDownloadModel(); };
      if (state === 'ready') setTimeout(close, 12000);
    };
    timer = setInterval(tick, 120);
    tick();
  }

  // Found: start the card, then the show if there is anywhere to stage it.
  function unlock() {
    progressCard();
    const box = document.getElementById('donateHaiku'), panel = document.getElementById('donatePanel');
    const cup = panel && panel.querySelector('.panel-body img');
    const button = document.getElementById('botSidebarBtn'), icon = document.getElementById('botSideIcon');
    if (box) box.blur();                                          // puts a phone's keyboard away
    const calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (calm || !cup || !button || !icon || !button.offsetParent) { closeAllPanels(); return; }
    let revealed = false;
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      closeAllPanels();
      const r = button.getBoundingClientRect();
      if (r.top < 140 || r.bottom > innerHeight - 140) button.scrollIntoView({ block: 'center', behavior: 'instant' });
    };
    setTimeout(() => play({ cup, button, icon }, reveal), 350);
  }
  return { unlock, play, skip };
})();
