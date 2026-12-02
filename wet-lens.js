// Water left on the lens after breaking the surface: drops with a highlight, a dark rim and a
// soft shadow, wavy streaks from the sheet of water draining off, and big drops that slide down,
// swallow the small ones in their way and leave a wet trail. Everything dries up after `ms`.
// wetLens({ ms }) -> the canvas (removed when done)
window.wetLens = function ({ ms = 5200 } = {}) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = "position:fixed;inset:0;width:100%;height:100%;z-index:1000;pointer-events:none";
  document.body.append(canvas);
  const ctx = canvas.getContext("2d");
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const W = innerWidth, H = innerHeight;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  ctx.scale(dpr, dpr);

  // the drop, drawn once: a lens is darker at its rim, bright along the bottom where it gathers
  // light, has a sharp highlight up and to the left, and a thin colour fringe at the edges
  const S = 128, sprite = document.createElement("canvas");
  sprite.width = S; sprite.height = S * 1.25; // room for the shadow below
  const g = sprite.getContext("2d");
  const c = S / 2, r = S * 0.42;
  const shadow = g.createRadialGradient(c, c + r * 0.35, r * 0.4, c, c + r * 0.35, r * 1.15);
  shadow.addColorStop(0, "rgba(0,20,28,0.22)");
  shadow.addColorStop(1, "rgba(0,20,28,0)");
  g.fillStyle = shadow;
  g.fillRect(0, 0, S, S * 1.25);
  const body = g.createRadialGradient(c, c + r * 0.12, 0, c, c, r);
  body.addColorStop(0, "rgba(255,255,255,0.2)");
  body.addColorStop(0.62, "rgba(255,255,255,0.06)");
  body.addColorStop(0.86, "rgba(0,26,36,0.2)");
  body.addColorStop(1, "rgba(0,26,36,0.34)");
  g.fillStyle = body;
  g.beginPath(); g.arc(c, c, r, 0, Math.PI * 2); g.fill();
  g.lineCap = "round";
  g.lineWidth = S * 0.045;
  g.strokeStyle = "rgba(255,255,255,0.6)";
  g.beginPath(); g.arc(c, c, r * 0.8, Math.PI * 0.2, Math.PI * 0.8); g.stroke();
  g.lineWidth = S * 0.025;
  g.strokeStyle = "rgba(255,110,160,0.35)";
  g.beginPath(); g.arc(c, c, r * 0.95, Math.PI * 1.05, Math.PI * 1.45); g.stroke();
  g.strokeStyle = "rgba(90,230,255,0.3)";
  g.beginPath(); g.arc(c, c, r * 0.95, Math.PI * 0.05, Math.PI * 0.4); g.stroke();
  g.fillStyle = "rgba(255,255,255,0.95)";
  g.beginPath(); g.ellipse(c - r * 0.32, c - r * 0.38, r * 0.17, r * 0.11, -0.6, 0, Math.PI * 2); g.fill();

  const rand = Math.random;
  const drops = [];
  const count = Math.min(700, Math.round((W * H) / 1900));
  for (let i = 0; i < count; i++) {
    const big = rand() < 0.07;
    const size = big ? 11 + rand() * 10 : 2 + Math.pow(rand(), 1.6) * 10;
    drops.push({
      x: rand() * W, y: rand() * H, r: size, sy: 1.05 + rand() * 0.2,
      dry: ms * (0.45 + rand() * 0.5),                    // when it has evaporated
      slide: big && rand() < 0.75 ? 300 + rand() * 1400 : -1, // when it starts to run
      v: 0, trail: [], alive: true,
    });
  }
  // the sheet of water draining off: wavy vertical streaks
  const streaks = Array.from({ length: Math.round(W / 40) }, () => ({
    x: rand() * W, amp: 4 + rand() * 10, freq: 0.006 + rand() * 0.01, ph: rand() * 6.28, w: 1 + rand() * 2.5,
  }));

  // the clock only runs while frames are drawn, so a hidden tab pauses the effect instead of skipping it
  let last = performance.now(), t = 0;
  function frame(now) {
    const dt = Math.min(50, now - last) / 1000;
    last = now;
    t += dt * 1000;
    ctx.clearRect(0, 0, W, H);

    // the sheet drains down and away in the first second, the streaks it leaves fade after it
    const sheet = Math.min(1, t / 900);
    if (sheet < 1) {
      const y = sheet * sheet * H * 1.2;
      const grad = ctx.createLinearGradient(0, y - H * 0.5, 0, y + 40);
      grad.addColorStop(0, "rgba(255,255,255,0)");
      grad.addColorStop(1, `rgba(220,245,250,${0.22 * (1 - sheet)})`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, y + 40);
    }
    const sa = Math.max(0, 1 - t / (ms * 0.8));
    if (sa > 0) {
      for (const s of streaks) {
        ctx.beginPath();
        for (let y = 0; y <= H; y += 12) {
          const x = s.x + Math.sin(y * s.freq + s.ph + t * 0.0006) * s.amp;
          y ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
        }
        ctx.lineWidth = s.w + 1.5;
        ctx.strokeStyle = `rgba(0,30,40,${0.06 * sa})`;
        ctx.stroke();
        ctx.lineWidth = s.w;
        ctx.strokeStyle = `rgba(255,255,255,${0.22 * sa})`;
        ctx.stroke();
      }
    }

    for (const d of drops) {
      if (!d.alive) continue;
      if (d.slide >= 0 && t > d.slide) { // running down, faster as it goes, wobbling a little
        d.v = Math.min(d.v + 900 * dt, 700);
        d.y += d.v * dt;
        d.x += Math.sin(d.y * 0.05) * 0.4;
        d.trail.push(d.x, d.y);
        for (const o of drops) { // it swallows small drops in its path
          if (o !== d && o.alive && o.slide < 0 && Math.abs(o.x - d.x) < d.r && Math.abs(o.y - d.y) < d.r) { o.alive = false; d.r = Math.min(20, d.r + o.r * 0.08); }
        }
        if (d.y - d.r > H) d.alive = false;
      }
      const life = 1 - Math.max(0, (t - d.dry * 0.6) / (d.dry * 0.4)); // evaporates towards its dry time
      if (life <= 0) { d.alive = false; continue; }
      if (d.trail.length > 2) {
        ctx.beginPath();
        ctx.moveTo(d.trail[0], d.trail[1]);
        for (let k = 2; k < d.trail.length; k += 2) ctx.lineTo(d.trail[k], d.trail[k + 1]);
        ctx.lineCap = "round";
        ctx.lineWidth = d.r * 0.3;
        ctx.strokeStyle = `rgba(255,255,255,${0.1 * life})`;
        ctx.stroke();
      }
      const rr = d.r * (0.6 + 0.4 * life);
      ctx.globalAlpha = Math.min(1, life * 1.5);
      ctx.drawImage(sprite, d.x - rr * 1.19, d.y - rr * 1.19 * d.sy, rr * 2.38, rr * 2.38 * 1.25 * d.sy);
      ctx.globalAlpha = 1;
    }

    if (t < ms) requestAnimationFrame(frame);
    else canvas.remove();
  }
  requestAnimationFrame(frame);
  return canvas;
};
