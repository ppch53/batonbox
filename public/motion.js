// Spring physics engine & reusable UI micro-interactions adapted from
// DesignBookmark Motion (exact stiffness/damping presets, zero dependencies).
// Runs an on-demand rAF loop that automatically sleeps when all springs settle.

const reduce =
  typeof matchMedia === "function" &&
  matchMedia("(prefers-reduced-motion: reduce)").matches;

export function createSpring(x, k = 400, c = 30) {
  return { x, v: 0, t: x, k, c: reduce ? 2 * Math.sqrt(k) : c };
}

export function tuneSpring(s, k, c) {
  s.k = k;
  s.c = reduce ? 2 * Math.sqrt(k) : c;
}

export function stepSpring(s, dt) {
  const a = -s.k * (s.x - s.t) - s.c * s.v;
  s.v += a * dt;
  s.x += s.v * dt;
}

export function clamp(v, a, b) {
  return Math.max(a, Math.min(b, v));
}

function springActive(s) {
  return Math.abs(s.x - s.t) > 0.002 || Math.abs(s.v) > 0.002;
}

const instances = new Set();
let rafId = 0;
let lastTime = 0;

function tick(now) {
  rafId = 0;
  const dt = Math.min((now - lastTime) / 1000, 1 / 30);
  lastTime = now;

  let anyActive = false;
  for (const inst of [...instances]) {
    if (inst.isConnected && !inst.isConnected()) {
      instances.delete(inst);
      continue;
    }
    const sub = 4;
    for (let k = 0; k < sub; k++) inst.frame(dt / sub);
    inst.render();
    if (inst.active()) anyActive = true;
  }

  if (anyActive && instances.size > 0) {
    rafId = requestAnimationFrame(tick);
  }
}

export function wakeMotion() {
  if (rafId || instances.size === 0) return;
  lastTime = performance.now();
  rafId = requestAnimationFrame(tick);
}

function registerInstance(inst) {
  instances.add(inst);
  wakeMotion();
  return () => instances.delete(inst);
}

// ---------------------------------------------------------------------------
// 1. Stretchy Spring Tab Pill (DesignBookmark Tab Pill: 620 40 / 170 19)
// ---------------------------------------------------------------------------
const tabInstances = new WeakMap();

export function syncSpringTabs(container, activeSelector = ".active") {
  if (!container) return;
  let inst = tabInstances.get(container);
  if (!inst) {
    let pill = container.querySelector(":scope > .spring-pill");
    if (!pill) {
      pill = document.createElement("span");
      pill.className = "spring-pill";
      pill.setAttribute("aria-hidden", "true");
      container.prepend(pill);
    }
    const A = createSpring(0, 620, 40);
    const B = createSpring(0, 620, 40);
    let curLeft = null;
    let visible = false;

    inst = {
      isConnected: () => container.isConnected,
      update(snap = false) {
        const active = container.querySelector(activeSelector);
        if (!active || active.hidden || active.offsetWidth === 0) {
          visible = false;
          pill.style.opacity = "0";
          return;
        }
        const left = active.offsetLeft;
        const right = left + active.offsetWidth;
        const top = active.offsetTop;
        const height = active.offsetHeight;
        pill.style.top = `${top}px`;
        pill.style.height = `${height}px`;
        visible = true;

        const firstPaint = curLeft === null;
        const dir = firstPaint || left >= curLeft ? 1 : -1;
        curLeft = left;
        A.t = left;
        B.t = right;

        if (firstPaint || snap || reduce) {
          A.x = A.t;
          A.v = 0;
          B.x = B.t;
          B.v = 0;
          this.render();
          return;
        }
        if (dir > 0) {
          tuneSpring(B, 620, 40);
          tuneSpring(A, 170, 19);
        } else {
          tuneSpring(A, 620, 40);
          tuneSpring(B, 170, 19);
        }
        wakeMotion();
      },
      frame(dt) {
        stepSpring(A, dt);
        stepSpring(B, dt);
      },
      render() {
        if (!visible) {
          pill.style.opacity = "0";
          return;
        }
        const x = Math.min(A.x, B.x);
        const w = Math.max(0, B.x - A.x);
        pill.style.opacity = "1";
        pill.style.transform = `translate3d(${x.toFixed(2)}px, 0, 0)`;
        pill.style.width = `${w.toFixed(2)}px`;
      },
      active() {
        return visible && (springActive(A) || springActive(B));
      },
    };
    tabInstances.set(container, inst);
    registerInstance(inst);
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => inst.update(true));
      ro.observe(container);
    }
  }
  inst.update(false);
}

// ---------------------------------------------------------------------------
// 2. Morph Copy Button (DesignBookmark Copy Button: 260 20, 420 18, 300 24)
// ---------------------------------------------------------------------------
const copySvg =
  '<svg class="cp-i-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const okSvg =
  '<svg class="cp-i-ok" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>';

const copyMap = new WeakMap();

export function triggerCopyMorph(button, copiedLabel = "已复制") {
  if (!button || !button.isConnected) return;
  let state = copyMap.get(button);
  const isIconOnly = button.classList.contains("icon-btn");

  if (!state) {
    const origText = (button.textContent || "").trim() || "复制";
    const origHtml = button.innerHTML;
    button.classList.add("morph-copy-btn");

    if (isIconOnly) {
      button.innerHTML = `<span class="cp-ic">${origHtml}${okSvg}</span>`;
      const ic = button.firstElementChild;
      const iCopy = ic.firstElementChild;
      const iOk = ic.lastElementChild;
      const I = createSpring(0, 420, 18);
      state = {
        timer: 0,
        isConnected: () => button.isConnected,
        trigger() {
          I.t = 1;
          button.classList.add("is-copied");
          clearTimeout(this.timer);
          this.timer = setTimeout(() => {
            I.t = 0;
            button.classList.remove("is-copied");
            wakeMotion();
          }, 1600);
          wakeMotion();
        },
        frame(dt) {
          stepSpring(I, dt);
        },
        render() {
          const i = clamp(I.x, -0.2, 1.2);
          iCopy.style.opacity = clamp(1 - i * 1.6, 0, 1).toFixed(3);
          iCopy.style.transform = `scale(${(1 - 0.5 * clamp(i, 0, 1)).toFixed(3)}) rotate(${(-40 * clamp(i, 0, 1)).toFixed(1)}deg)`;
          iOk.style.opacity = clamp(i * 1.6 - 0.4, 0, 1).toFixed(3);
          iOk.style.transform = `scale(${(0.4 + 0.6 * i).toFixed(3)})`;
        },
        active: () => springActive(I),
      };
    } else {
      button.innerHTML = `<span class="cp-ic">${copySvg}${okSvg}</span><span class="cp-roll"><span class="cp-w"><b>${origText}</b><b>${copiedLabel}</b></span></span>`;
      const iCopy = button.querySelector(".cp-i-copy");
      const iOk = button.querySelector(".cp-i-ok");
      const roll = button.querySelector(".cp-roll");
      const wEl = button.querySelector(".cp-w");
      const [a, b] = wEl.children;
      const R = createSpring(0, 260, 20);
      const I = createSpring(0, 420, 18);
      const w0 = a.offsetWidth || 32;
      const RW = createSpring(w0, 300, 24);
      const widths = () => [a.offsetWidth || w0, b.offsetWidth || w0];

      state = {
        timer: 0,
        isConnected: () => button.isConnected,
        trigger() {
          const [, w1] = widths();
          R.t = 1;
          I.t = 1;
          RW.t = w1;
          button.classList.add("is-copied");
          clearTimeout(this.timer);
          this.timer = setTimeout(() => {
            const [wOrig] = widths();
            R.t = 0;
            I.t = 0;
            RW.t = wOrig;
            button.classList.remove("is-copied");
            wakeMotion();
          }, 1600);
          wakeMotion();
        },
        frame(dt) {
          stepSpring(R, dt);
          stepSpring(I, dt);
          stepSpring(RW, dt);
        },
        render() {
          roll.style.width = `${Math.max(12, RW.x).toFixed(2)}px`;
          wEl.style.transform = `translateY(${(-18 * R.x).toFixed(2)}px)`;
          const i = clamp(I.x, -0.2, 1.2);
          iCopy.style.opacity = clamp(1 - i * 1.6, 0, 1).toFixed(3);
          iCopy.style.transform = `scale(${(1 - 0.5 * clamp(i, 0, 1)).toFixed(3)}) rotate(${(-40 * clamp(i, 0, 1)).toFixed(1)}deg)`;
          iOk.style.opacity = clamp(i * 1.6 - 0.4, 0, 1).toFixed(3);
          iOk.style.transform = `scale(${(0.4 + 0.6 * i).toFixed(3)})`;
        },
        active: () => springActive(R) || springActive(I) || springActive(RW),
      };
    }
    copyMap.set(button, state);
    registerInstance(state);
    state.render();
  }
  state.trigger();
}

// ---------------------------------------------------------------------------
// 3. Morph Tooltip (DesignBookmark Morph Tooltip: 620 36 / 190 19 / 300 22 / 420 24 / 520 16)
// One shared tooltip stretches between toolbar buttons with chasing tail & blurred label glide.
// ---------------------------------------------------------------------------
export function mountMorphTooltip(barEl, items, { placement = "bottom" } = {}) {
  if (!barEl || !items.length) return () => {};
  barEl.classList.add("morph-bar", `morph-tip-${placement}`);

  let hl = barEl.querySelector(":scope > .morph-hl");
  if (!hl) {
    hl = document.createElement("i");
    hl.className = "morph-hl";
    hl.setAttribute("aria-hidden", "true");
    barEl.prepend(hl);
  }
  let tail = barEl.querySelector(":scope > .morph-tail");
  if (!tail) {
    tail = document.createElement("i");
    tail.className = "morph-tail";
    tail.setAttribute("aria-hidden", "true");
    barEl.append(tail);
  }
  let tip = barEl.querySelector(":scope > .morph-tip");
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "morph-tip";
    tip.setAttribute("role", "tooltip");
    barEl.append(tip);
  }
  tip.innerHTML = "";

  const LEAD = [620, 36];
  const TRAIL = [190, 19];
  const labs = items.map(({ label, kbd }) => {
    const span = document.createElement("span");
    span.className = "morph-lab";
    span.innerHTML = kbd ? `${label}<kbd>${kbd}</kbd>` : label;
    tip.append(span);
    return { el: span, o: createSpring(0, 420, 32), dir: 0, w: 72 };
  });

  const tools = items.map(({ el }) => ({
    el,
    ic: el.querySelector("svg") || el.firstElementChild,
    p: createSpring(1, 520, 16),
  }));

  const TL = createSpring(0, ...LEAD);
  const TR = createSpring(0, ...LEAD);
  const TX = createSpring(0, 300, 22);
  const HL = createSpring(0, ...LEAD);
  const HR = createSpring(0, ...LEAD);
  const A = createSpring(0, 420, 24);
  let cur = -1;
  let hideTimer = 0;

  const measure = () => {
    labs.forEach((l) => {
      l.w = l.el.offsetWidth || l.w;
    });
    if (cur > -1) place(cur, false);
  };

  function geom(el) {
    const br = barEl.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    return {
      left: er.left - br.left,
      width: er.width,
      center: er.left - br.left + er.width / 2,
    };
  }

  function place(i, snap) {
    const g = geom(tools[i].el);
    if (!g.width) return;
    const half = (labs[i].el.offsetWidth || labs[i].w) / 2;
    const targets = [
      [TL, g.center - half],
      [TR, g.center + half],
      [TX, g.center],
      [HL, g.left],
      [HR, g.left + g.width],
    ];
    targets.forEach(([s, v]) => {
      s.t = v;
      if (snap || reduce) {
        s.x = v;
        s.v = 0;
      }
    });
  }

  function point(i) {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }
    if (i === cur) {
      A.t = 1;
      wakeMotion();
      return;
    }
    const dir = cur < 0 ? 0 : Math.sign(i - cur);
    if (A.x < 0.3) {
      place(i, true);
      labs.forEach((l, k) => {
        l.o.x = l.o.t = k === i ? 1 : 0;
        l.o.v = 0;
        l.dir = 0;
      });
    } else {
      const right = dir >= 0;
      [TR, HR].forEach((s) => tuneSpring(s, ...(right ? LEAD : TRAIL)));
      [TL, HL].forEach((s) => tuneSpring(s, ...(right ? TRAIL : LEAD)));
      place(i, false);
      labs.forEach((l, k) => {
        if (k === i) {
          l.dir = dir;
          l.o.t = 1;
        } else if (l.o.t === 1) {
          l.dir = -dir;
          l.o.t = 0;
        }
      });
    }
    cur = i;
    A.t = 1;
    wakeMotion();
  }

  function leave() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = 0;
      A.t = 0;
      cur = -1;
      wakeMotion();
    }, 120);
  }

  const cleanups = [];
  tools.forEach((t, i) => {
    const onEnter = () => point(i);
    const onDown = () => {
      t.p.x = 0.8;
      wakeMotion();
    };
    t.el.addEventListener("pointerenter", onEnter);
    t.el.addEventListener("focus", onEnter);
    t.el.addEventListener("blur", leave);
    t.el.addEventListener("pointerdown", onDown);
    cleanups.push(() => {
      t.el.removeEventListener("pointerenter", onEnter);
      t.el.removeEventListener("focus", onEnter);
      t.el.removeEventListener("blur", leave);
      t.el.removeEventListener("pointerdown", onDown);
    });
  });
  barEl.addEventListener("pointerleave", leave);
  cleanups.push(() => barEl.removeEventListener("pointerleave", leave));

  measure();
  if (document.fonts?.ready) document.fonts.ready.then(measure);

  const inst = {
    isConnected: () => barEl.isConnected,
    frame(dt) {
      [TL, TR, TX, HL, HR, A].forEach((s) => stepSpring(s, dt));
      labs.forEach((l) => stepSpring(l.o, dt));
      tools.forEach((t) => stepSpring(t.p, dt));
    },
    render() {
      const a = clamp(A.x, 0, 1.15);
      const op = clamp(A.x, 0, 1);
      const barW = barEl.clientWidth || 300;
      const l0 = Math.min(TL.x, TR.x - 36);
      const w = Math.max(36, TR.x - l0);
      const maxRight = barW + 16;
      const l = clamp(l0, -16, Math.max(-16, maxRight - w));
      const yShift = placement === "bottom" ? -(1 - a) * 6 : (1 - a) * 6;
      tip.style.width = `${w.toFixed(2)}px`;
      tip.style.opacity = op.toFixed(3);
      tip.style.transform = `translate3d(${l.toFixed(2)}px, ${yShift.toFixed(2)}px, 0) scale(${(0.76 + 0.24 * a).toFixed(4)})`;

      const tx = clamp(TX.x, l + 12, l + w - 12);
      const tyShift = placement === "bottom" ? -(1 - a) * 8 : (1 - a) * 8;
      tail.style.opacity = op.toFixed(3);
      tail.style.transform = `translate3d(${(tx - 5).toFixed(2)}px, ${tyShift.toFixed(2)}px, 0) rotate(45deg) scale(${a.toFixed(3)})`;

      hl.style.opacity = (op * 0.95).toFixed(3);
      const hx = Math.min(HL.x, HR.x - 16);
      const hw = Math.max(16, HR.x - hx);
      hl.style.width = `${hw.toFixed(2)}px`;
      hl.style.transform = `translate3d(${hx.toFixed(2)}px, 0, 0)`;

      labs.forEach((lb) => {
        const o = clamp(lb.o.x, 0, 1);
        lb.el.style.opacity = o.toFixed(3);
        lb.el.style.transform = `translateX(calc(-50% + ${(lb.dir * (1 - o) * 12).toFixed(2)}px))`;
        lb.el.style.filter = o > 0.03 && o < 0.97 ? `blur(${((1 - o) * 2.5).toFixed(2)}px)` : "none";
      });
      tools.forEach((t) => {
        if (t.ic) t.ic.style.transform = `scale(${t.p.x.toFixed(4)})`;
      });
    },
    active() {
      return (
        [TL, TR, TX, HL, HR, A].some(springActive) ||
        labs.some((l) => springActive(l.o)) ||
        tools.some((t) => springActive(t.p))
      );
    },
  };

  const unregister = registerInstance(inst);
  return () => {
    clearTimeout(hideTimer);
    unregister();
    cleanups.forEach((fn) => fn());
  };
}

// ---------------------------------------------------------------------------
// 4. Interactive File Drop Core (DesignBookmark File Drop springs)
// Real chunked upload progress drives the circular ring, green flood & checkmark draw!
// ---------------------------------------------------------------------------
export function mountFileDrop(zoneEl) {
  if (!zoneEl) return null;
  const core = zoneEl.querySelector(".drop-core");
  const g = zoneEl.querySelector(".drop-green");
  const ring = zoneEl.querySelector(".drop-ring");
  const arc = zoneEl.querySelector(".drop-arc");
  const up = zoneEl.querySelector(".drop-up");
  const pct = zoneEl.querySelector(".drop-pct");
  const ok = zoneEl.querySelector(".drop-ok");
  const tick = zoneEl.querySelector(".drop-tick");
  const titleBox = zoneEl.querySelector(".drop-line-title");
  const subBox = zoneEl.querySelector(".drop-line-sub");
  if (!core || !arc) return null;

  const CIRC = 2 * Math.PI * 30;
  arc.style.strokeDasharray = CIRC.toFixed(2);
  arc.style.strokeDashoffset = CIRC.toFixed(2);

  const IDLE_T = titleBox?.firstElementChild?.textContent || "拖拽、点击或粘贴";
  const IDLE_S = subBox?.firstElementChild?.textContent ?? "";

  const makeLine = (el) => ({
    el,
    cur: el.firstElementChild,
    old: null,
    o: createSpring(1, 360, 30),
  });
  const T = makeLine(titleBox);
  const U = makeLine(subBox);

  function say(lineObj, text) {
    if (!lineObj.el || lineObj.cur.textContent === text) return;
    if (lineObj.old) lineObj.old.remove();
    lineObj.old = lineObj.cur;
    lineObj.cur = document.createElement("span");
    lineObj.cur.textContent = text;
    lineObj.el.append(lineObj.cur);
    lineObj.o.x = 0;
    lineObj.o.v = 0;
    lineObj.o.t = 1;
    wakeMotion();
  }

  const ZS = createSpring(1, 380, 16);
  const ZH = createSpring(0, 300, 26);
  const CS = createSpring(1, 420, 14);
  const UP = createSpring(1, 420, 30);
  const PO = createSpring(0, 420, 30);
  const RO = createSpring(0, 300, 30);
  const G = createSpring(0, 260, 21);
  const K = createSpring(0, 200, 26);
  const P = createSpring(0, 240, 26);

  let phase = "idle";
  let hover = false;
  let dragOver = false;
  let clock = 0;
  let resetTimer = 0;

  zoneEl.addEventListener("pointerenter", () => {
    hover = true;
    wakeMotion();
  });
  zoneEl.addEventListener("pointerleave", () => {
    hover = false;
    wakeMotion();
  });
  zoneEl.addEventListener("pointerdown", () => {
    ZS.x = 0.982;
    wakeMotion();
  });
  zoneEl.addEventListener("dragenter", () => {
    dragOver = true;
    wakeMotion();
  });
  zoneEl.addEventListener("dragover", () => {
    if (!dragOver) {
      dragOver = true;
      wakeMotion();
    }
  });
  zoneEl.addEventListener("dragleave", () => {
    dragOver = false;
    wakeMotion();
  });
  zoneEl.addEventListener("drop", () => {
    dragOver = false;
    wakeMotion();
  });

  const controller = {
    begin(filename, subText = "准备上传…") {
      clearTimeout(resetTimer);
      phase = "upload";
      P.x = P.t = 0;
      P.v = 0;
      UP.t = 0;
      PO.t = 1;
      RO.t = 1;
      G.t = 0;
      K.t = 0;
      CS.x = 1.18;
      ZS.x = 0.975;
      say(T, "正在上传 " + filename);
      say(U, subText);
      wakeMotion();
    },
    progress(percent, subText) {
      if (phase !== "upload") return;
      P.t = clamp(percent / 100, 0, 1);
      if (subText && U.cur) U.cur.textContent = subText;
      wakeMotion();
    },
    done(filename, detailText) {
      clearTimeout(resetTimer);
      phase = "done";
      P.t = 1;
      PO.t = 0;
      RO.t = 0;
      G.t = 1;
      K.t = 1;
      CS.x = 0.85;
      say(T, "上传完成");
      say(U, detailText || filename);
      wakeMotion();
      resetTimer = setTimeout(() => controller.reset(), 2200);
    },
    reset() {
      clearTimeout(resetTimer);
      phase = "idle";
      G.t = 0;
      K.t = 0;
      UP.t = 1;
      PO.t = 0;
      RO.t = 0;
      P.t = 0;
      say(T, IDLE_T);
      say(U, IDLE_S);
      wakeMotion();
    },
  };

  const inst = {
    isConnected: () => zoneEl.isConnected,
    frame(dt) {
      clock += dt;
      ZH.t = phase === "idle" && (hover || dragOver) ? 1 : 0;
      [ZS, ZH, CS, UP, PO, RO, G, K, P, T.o, U.o].forEach((s) => stepSpring(s, dt));
    },
    render() {
      const h = clamp(ZH.x, 0, 1);
      zoneEl.style.setProperty("--h", h.toFixed(3));
      const scale = ZS.x * (1 + (dragOver ? 0.015 : 0.006) * h);
      zoneEl.style.transform = Math.abs(scale - 1) > 0.0005 ? `scale(${scale.toFixed(4)})` : "";
      core.style.transform = `translateY(${(-4 * h).toFixed(2)}px) scale(${CS.x.toFixed(4)})`;

      const bob = dragOver && !reduce ? -3 * h * (0.5 + 0.5 * Math.sin(clock * 7)) : 0;
      up.style.opacity = clamp(UP.x, 0, 1).toFixed(3);
      up.style.transform = `translateY(${(bob + (1 - UP.x) * -10).toFixed(2)}px) scale(${(0.65 + 0.35 * UP.x).toFixed(3)})`;
      pct.style.opacity = clamp(PO.x, 0, 1).toFixed(3);
      pct.style.transform = `scale(${(0.72 + 0.28 * PO.x).toFixed(3)})`;
      ring.style.opacity = clamp(RO.x, 0, 1).toFixed(3);
      arc.style.strokeDashoffset = (CIRC * (1 - clamp(P.x, 0, 1))).toFixed(2);
      g.style.transform = `scale(${Math.max(0, G.x).toFixed(4)})`;
      ok.style.opacity = clamp(K.x * 4, 0, 1).toFixed(3);
      tick.style.strokeDashoffset = (24 * (1 - clamp(K.x, 0, 1))).toFixed(2);
      if (phase === "upload") {
        const n = String(Math.round(clamp(P.x, 0, 1) * 100));
        if (pct.textContent !== n) pct.textContent = n;
      }
      [T, U].forEach((l) => {
        const o = clamp(l.o.x, 0, 1);
        l.cur.style.opacity = clamp((o - 0.35) / 0.65, 0, 1).toFixed(3);
        l.cur.style.transform = `translateY(${((1 - l.o.x) * 14).toFixed(2)}px)`;
        if (l.old) {
          if (o > 0.985) {
            l.old.remove();
            l.old = null;
          } else {
            l.old.style.opacity = clamp(1 - o * 1.8, 0, 1).toFixed(3);
            l.old.style.transform = `translateY(${(-l.o.x * 14).toFixed(2)}px)`;
          }
        }
      });
    },
    active() {
      return (
        (dragOver && phase === "idle" && !reduce) ||
        [ZS, ZH, CS, UP, PO, RO, G, K, P, T.o, U.o].some(springActive)
      );
    },
  };

  registerInstance(inst);
  inst.render();
  return controller;
}

// ---------------------------------------------------------------------------
// 5. Cross-Document Workspace Navigation & Directional Content Glides
// ---------------------------------------------------------------------------
const PAGE_ORDER = { home: 0, handoffs: 1, grants: 2 };
const NAV_DIR_KEY = "r2_nav_dir";
const SPRING_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const supportsAnimate = (el) => Boolean(el && typeof el.animate === "function");

export function initWorkspaceTransitions(currentPage) {
  const curIdx = PAGE_ORDER[currentPage] ?? 0;
  let pendingDir = "";
  try {
    pendingDir = sessionStorage.getItem(NAV_DIR_KEY) || "";
    if (pendingDir) sessionStorage.removeItem(NAV_DIR_KEY);
  } catch {}

  if (pendingDir && !reduce) {
    requestAnimationFrame(() => {
      const main = document.querySelector("main.app-shell, main.agent-shell");
      if (supportsAnimate(main)) {
        const dx = pendingDir === "backward" ? -16 : 16;
        main.animate(
          [
            { opacity: 0.01, transform: `translate3d(${dx}px, 0, 0) scale(0.992)` },
            { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
          ],
          { duration: 260, easing: SPRING_EASE, fill: "none" },
        );
      }
    });
  }

  document.addEventListener("click", (event) => {
    const link = event.target?.closest?.("a[data-view], a.brand-group");
    if (!link) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const targetView = link.dataset.view || (link.getAttribute("href") === "/" ? "home" : "");
    if (!(targetView in PAGE_ORDER)) return;
    const targetIdx = PAGE_ORDER[targetView];
    if (targetIdx === curIdx) return;
    const dir = targetIdx > curIdx ? "forward" : "backward";
    try {
      sessionStorage.setItem(NAV_DIR_KEY, dir);
    } catch {}
  });
}

export function animateDirectionalList(containerEl, dir = 1, itemSelector = null) {
  if (reduce || !supportsAnimate(containerEl)) return;
  const sign = dir < 0 ? -1 : 1;
  containerEl.getAnimations().forEach((a) => a.cancel());
  containerEl.animate(
    [
      {
        opacity: 0.25,
        transform: `translate3d(${sign * 14}px, 0, 0)`,
      },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ],
    { duration: 240, easing: SPRING_EASE },
  );
  if (itemSelector) {
    const items = Array.from(containerEl.querySelectorAll(itemSelector)).slice(0, 5);
    items.forEach((item, idx) => {
      if (!supportsAnimate(item)) return;
      item.getAnimations().forEach((a) => a.cancel());
      item.animate(
        [
          { opacity: 0, transform: `translate3d(${sign * 6}px, 4px, 0)` },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        {
          duration: 210,
          delay: idx * 18,
          easing: SPRING_EASE,
          fill: "backwards",
        },
      );
    });
  }
}

// ---------------------------------------------------------------------------
// 6. Reversible FLIP 2D Annotation Dissolve & Reflow Engine
// - Resolve (批改 -> 正文 fast ~250ms, or 定稿/领取 ceremonial ~440ms):
//   red <del> & yellow .anno-note evaporate upward as ink mist while surviving
//   words smoothly FLIP-glide along true 2D trajectories and green <ins> dries.
// - Reveal (正文 -> 批改 fast ~240ms):
//   exact reverse: surviving words smoothly part aside, annotations materialize
//   out of mist, and green additions bloom back in.
// ---------------------------------------------------------------------------
const annoEpochMap = new WeakMap();
const TOKEN_RE =
  /(\s+|[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]{1,2}|[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+)/g;

function nextAnnoEpoch(el) {
  const next = (annoEpochMap.get(el) || 0) + 1;
  annoEpochMap.set(el, next);
  return next;
}

export function cancelAnnotationMotion(containerEl) {
  if (!containerEl) return;
  nextAnnoEpoch(containerEl);
  containerEl.getAnimations?.({ subtree: true }).forEach((a) => a.cancel());
  containerEl.style.height = "";
  containerEl.style.overflow = "";
}

function splitIntoTokens(text) {
  const parts = [];
  const lines = String(text ?? "").split("\n");
  lines.forEach((line, li) => {
    if (li > 0) parts.push({ newline: true });
    if (!line) return;
    const matches = line.match(TOKEN_RE) || [line];
    for (const m of matches) {
      if (/^\s+$/.test(m)) parts.push({ space: m });
      else parts.push({ text: m });
    }
  });
  return parts;
}

function estimateTokenCount(docEl) {
  const text = docEl.textContent || "";
  return Math.ceil(text.length / 2.2);
}

function tokenizeAnnotatedDoc(docEl) {
  const useFlip = estimateTokenCount(docEl) <= 220;
  const surviving = [];
  const dissolving = [];
  const inks = [];

  if (!useFlip) {
    return {
      useFlip: false,
      surviving,
      dissolving: Array.from(docEl.querySelectorAll(".anno-del, .anno-note")),
      inks: Array.from(docEl.querySelectorAll(".anno-add, .anno-anchor")),
    };
  }

  const children = Array.from(docEl.childNodes);
  for (const node of children) {
    if (node.nodeType === 3) {
      const frag = document.createDocumentFragment();
      for (const tok of splitIntoTokens(node.nodeValue)) {
        if (tok.newline) {
          frag.append(document.createTextNode("\n"));
        } else if (tok.space) {
          frag.append(document.createTextNode(tok.space));
        } else {
          const span = document.createElement("span");
          span.className = "anno-seg";
          span.textContent = tok.text;
          frag.append(span);
          surviving.push(span);
        }
      }
      node.replaceWith(frag);
      continue;
    }

    if (node.nodeType !== 1) continue;

    if (node.classList.contains("anno-note")) {
      dissolving.push(node);
      continue;
    }

    if (node.classList.contains("anno-del")) {
      const rects = node.getClientRects();
      if (rects.length <= 1 && !node.textContent.includes("\n")) {
        dissolving.push(node);
      } else {
        const frag = document.createDocumentFragment();
        const tokens = splitIntoTokens(node.textContent);
        const pieces = [];
        for (const tok of tokens) {
          if (tok.newline) {
            frag.append(document.createTextNode("\n"));
          } else if (tok.space) {
            frag.append(document.createTextNode(tok.space));
          } else {
            const del = document.createElement("del");
            del.className = "anno-del anno-seg-piece";
            del.textContent = tok.text;
            frag.append(del);
            pieces.push(del);
            dissolving.push(del);
          }
        }
        if (pieces.length) {
          pieces[0].classList.add("anno-seg-first");
          pieces[pieces.length - 1].classList.add("anno-seg-last");
        }
        node.replaceWith(frag);
      }
      continue;
    }

    if (node.classList.contains("anno-add") || node.classList.contains("anno-anchor")) {
      const isAdd = node.classList.contains("anno-add");
      const tag = isAdd ? "ins" : "mark";
      const baseCls = isAdd ? "anno-add" : "anno-anchor";
      const frag = document.createDocumentFragment();
      const tokens = splitIntoTokens(node.textContent);
      const pieces = [];
      for (const tok of tokens) {
        if (tok.newline) {
          frag.append(document.createTextNode("\n"));
        } else if (tok.space) {
          const sp = document.createElement(tag);
          sp.className = `${baseCls} anno-seg-space`;
          sp.textContent = tok.space;
          frag.append(sp);
          inks.push(sp);
        } else {
          const el = document.createElement(tag);
          el.className = `${baseCls} anno-seg anno-seg-piece`;
          el.textContent = tok.text;
          frag.append(el);
          pieces.push(el);
          surviving.push(el);
          inks.push(el);
        }
      }
      if (pieces.length) {
        pieces[0].classList.add("anno-seg-first");
        pieces[pieces.length - 1].classList.add("anno-seg-last");
      }
      node.replaceWith(frag);
    }
  }

  return { useFlip: true, surviving, dissolving, inks };
}

function animateHeight(el, fromH, toH, duration) {
  if (!supportsAnimate(el) || Math.abs(fromH - toH) < 1) return null;
  el.style.overflow = "hidden";
  const anim = el.animate([{ height: `${fromH}px` }, { height: `${toH}px` }], {
    duration,
    easing: SPRING_EASE,
    fill: "forwards",
  });
  return anim;
}

function animateCollapseExtra(elements, duration) {
  const anims = [];
  for (const el of elements) {
    if (!el || !el.isConnected || !supportsAnimate(el)) continue;
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    if (!rect.width && !rect.height) continue;

    if (cs.display === "inline-flex" || cs.display === "inline-block") {
      el.style.overflow = "hidden";
      anims.push(
        el.animate(
          [
            {
              opacity: 1,
              maxWidth: `${rect.width + 4}px`,
              paddingLeft: cs.paddingLeft,
              paddingRight: cs.paddingRight,
              marginLeft: cs.marginLeft,
              marginRight: cs.marginRight,
              transform: "translate3d(0,0,0) scale(1)",
              filter: "blur(0px)",
            },
            {
              opacity: 0,
              maxWidth: "0px",
              paddingLeft: "0px",
              paddingRight: "0px",
              marginLeft: "0px",
              marginRight: "0px",
              transform: "translate3d(0,-4px,0) scale(0.88)",
              filter: "blur(4px)",
            },
          ],
          { duration: Math.round(duration * 0.72), easing: SPRING_EASE, fill: "forwards" },
        ),
      );
    } else {
      el.style.overflow = "hidden";
      anims.push(
        el.animate(
          [
            {
              opacity: 1,
              height: `${rect.height}px`,
              marginTop: cs.marginTop,
              marginBottom: cs.marginBottom,
              paddingTop: cs.paddingTop,
              paddingBottom: cs.paddingBottom,
              transform: "translate3d(0,0,0) scale(1)",
              filter: "blur(0px)",
            },
            {
              opacity: 0,
              height: "0px",
              marginTop: "0px",
              marginBottom: "0px",
              paddingTop: "0px",
              paddingBottom: "0px",
              transform: "translate3d(0,-6px,0) scale(0.97)",
              filter: "blur(4px)",
            },
          ],
          { duration: Math.round(duration * 0.85), easing: SPRING_EASE, fill: "forwards" },
        ),
      );
    }
  }
  return anims;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function animateAnnotationResolve(
  containerEl,
  finalHtml,
  { mode = "toggle", collapseEls = [] } = {},
) {
  if (!containerEl || !containerEl.isConnected) return false;
  const epoch = nextAnnoEpoch(containerEl);
  const doc = containerEl.querySelector(".annotated-doc");
  const isCeremonial = mode === "finalize";

  if (
    reduce ||
    !supportsAnimate(containerEl)
  ) {
    if (typeof finalHtml === "string") containerEl.innerHTML = finalHtml;
    return true;
  }

  if (!doc || !doc.querySelector(".anno-del, .anno-note, .anno-add, .anno-anchor")) {
    if (collapseEls.length) {
      animateCollapseExtra(collapseEls, 240);
      await wait(245);
      if (annoEpochMap.get(containerEl) !== epoch || !containerEl.isConnected) return false;
    }
    if (typeof finalHtml === "string") containerEl.innerHTML = finalHtml;
    return true;
  }

  const dissolveDur = isCeremonial ? 290 : 185;
  const reflowDur = isCeremonial ? 390 : 245;
  const reflowDelay = isCeremonial ? 42 : 20;
  const driftY = isCeremonial ? -9 : -6;
  const blurPx = isCeremonial ? 5.5 : 4;
  const staggerMax = isCeremonial ? 110 : 50;

  doc.style.position = "relative";
  const startHeight = containerEl.getBoundingClientRect().height;
  const { useFlip, surviving, dissolving, inks } = tokenizeAnnotatedDoc(doc);

  // Measure BEFORE removing annotations from layout
  const docRect = doc.getBoundingClientRect();
  const firstRects = new Map();
  if (useFlip) {
    for (const el of surviving) {
      firstRects.set(el, el.getBoundingClientRect());
    }
  }

  // Spawn exact-position ghosts for dissolving deletions & notes
  const ghosts = [];
  for (const el of dissolving) {
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    const ghost = el.cloneNode(true);
    ghost.classList.add("anno-ghost");
    ghost.style.left = `${(r.left - docRect.left).toFixed(2)}px`;
    ghost.style.top = `${(r.top - docRect.top).toFixed(2)}px`;
    ghost.style.width = `${r.width.toFixed(2)}px`;
    ghost.style.height = `${r.height.toFixed(2)}px`;
    ghosts.push(ghost);
  }

  // Capture computed ink colors before stripping highlights
  const inkStyles = inks.map((el) => {
    const cs = getComputedStyle(el);
    return { el, bg: cs.backgroundColor, color: cs.color };
  });

  // Remove deletions & notes from flow, neutralize add/anchor box padding for true clean layout
  dissolving.forEach((el) => {
    el.style.display = "none";
  });
  inks.forEach((el) => el.classList.add("anno-plain"));
  ghosts.forEach((g) => doc.append(g));

  // Measure AFTER positions
  const settledHeight = containerEl.getBoundingClientRect().height;
  const deltas = [];
  if (useFlip) {
    for (const el of surviving) {
      const first = firstRects.get(el);
      if (!first) continue;
      const last = el.getBoundingClientRect();
      const dx = first.left - last.left;
      const dy = first.top - last.top;
      if (Math.abs(dx) > 0.4 || Math.abs(dy) > 0.4) {
        deltas.push({ el, dx, dy });
      }
    }
  }

  // Play ghost ink-mist evaporation (top-to-bottom subtle cascade)
  const stepDelay =
    ghosts.length > 1 ? Math.min(isCeremonial ? 26 : 12, staggerMax / ghosts.length) : 0;
  ghosts.forEach((ghost, idx) => {
    ghost.animate(
      [
        { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)", filter: "blur(0px)" },
        {
          opacity: 0,
          transform: `translate3d(0, ${driftY}px, 0) scale(0.92)`,
          filter: `blur(${blurPx}px)`,
        },
      ],
      {
        duration: dissolveDur,
        delay: Math.round(idx * stepDelay),
        easing: "cubic-bezier(0.32, 0, 0.2, 1)",
        fill: "forwards",
      },
    );
  });

  // Play FLIP 2D reflow of surviving words
  for (const { el, dx, dy } of deltas) {
    el.animate(
      [
        { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` },
        { transform: "translate3d(0, 0, 0)" },
      ],
      {
        duration: reflowDur,
        delay: reflowDelay,
        easing: SPRING_EASE,
        fill: "backwards",
      },
    );
  }

  // Dry green additions & amber anchors into normal text ink
  const bodyColor = getComputedStyle(doc).color;
  for (const { el, bg, color } of inkStyles) {
    el.animate(
      [
        { backgroundColor: bg, color },
        { backgroundColor: "rgba(0, 0, 0, 0)", color: bodyColor },
      ],
      {
        duration: reflowDur,
        delay: Math.round(reflowDelay * 0.6),
        easing: SPRING_EASE,
        fill: "forwards",
      },
    );
  }

  // Collapse extra chrome (badge, summary, switcher) in ceremonial finalize/claim mode
  if (collapseEls.length) {
    animateCollapseExtra(collapseEls, reflowDur + reflowDelay);
  }

  // Smooth container height transition
  const hAnim = animateHeight(containerEl, startHeight, settledHeight, reflowDur + reflowDelay);

  await wait(reflowDur + reflowDelay + 20);
  if (annoEpochMap.get(containerEl) !== epoch || !containerEl.isConnected) return false;

  ghosts.forEach((g) => g.remove());
  hAnim?.cancel();

  // Seamless handover to rendered formal Markdown if provided
  if (typeof finalHtml === "string") {
    const preMdHeight = containerEl.getBoundingClientRect().height;
    containerEl.innerHTML = finalHtml;
    containerEl.style.height = "";
    const mdHeight = containerEl.getBoundingClientRect().height;
    const body = containerEl.firstElementChild;
    if (supportsAnimate(body)) {
      body.animate([{ opacity: 0.72 }, { opacity: 1 }], {
        duration: 150,
        easing: "ease-out",
      });
    }
    const mdHAnim = animateHeight(containerEl, preMdHeight, mdHeight, 170);
    if (mdHAnim) {
      await wait(175);
      if (annoEpochMap.get(containerEl) !== epoch || !containerEl.isConnected) return false;
      mdHAnim.cancel();
    }
  }

  containerEl.style.height = "";
  containerEl.style.overflow = "";
  return true;
}

export async function animateAnnotationReveal(containerEl, annotatedHtml) {
  if (!containerEl || !containerEl.isConnected) return false;
  const epoch = nextAnnoEpoch(containerEl);

  if (reduce || !supportsAnimate(containerEl)) {
    containerEl.innerHTML = annotatedHtml;
    return true;
  }

  const startHeight = containerEl.getBoundingClientRect().height;
  containerEl.innerHTML = annotatedHtml;
  const doc = containerEl.querySelector(".annotated-doc");
  if (!doc || !doc.querySelector(".anno-del, .anno-note, .anno-add, .anno-anchor")) {
    const endH = containerEl.getBoundingClientRect().height;
    const ha = animateHeight(containerEl, startHeight, endH, 200);
    if (ha) {
      await wait(205);
      if (annoEpochMap.get(containerEl) !== epoch || !containerEl.isConnected) return false;
      ha.cancel();
    }
    containerEl.style.height = "";
    containerEl.style.overflow = "";
    return true;
  }

  const dur = 240;
  const { useFlip, surviving, dissolving, inks } = tokenizeAnnotatedDoc(doc);

  // Start in collapsed clean-ink layout to capture "First" positions
  dissolving.forEach((el) => {
    el.style.display = "none";
  });
  inks.forEach((el) => el.classList.add("anno-plain"));

  const firstRects = new Map();
  if (useFlip) {
    for (const el of surviving) {
      firstRects.set(el, el.getBoundingClientRect());
    }
  }

  // Restore annotations into flow to capture "Last" positions
  dissolving.forEach((el) => {
    el.style.display = "";
  });
  inks.forEach((el) => el.classList.remove("anno-plain"));

  const endHeight = containerEl.getBoundingClientRect().height;
  const deltas = [];
  if (useFlip) {
    for (const el of surviving) {
      const first = firstRects.get(el);
      if (!first) continue;
      const last = el.getBoundingClientRect();
      const dx = first.left - last.left;
      const dy = first.top - last.top;
      if (Math.abs(dx) > 0.4 || Math.abs(dy) > 0.4) {
        deltas.push({ el, dx, dy });
      }
    }
  }

  // Play FLIP 2D outward slide of surviving words
  for (const { el, dx, dy } of deltas) {
    el.animate(
      [
        { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` },
        { transform: "translate3d(0, 0, 0)" },
      ],
      { duration: dur, easing: SPRING_EASE },
    );
  }

  // Materialize red deletions & yellow notes out of soft ink mist
  const stepDelay = dissolving.length > 1 ? Math.min(12, 48 / dissolving.length) : 0;
  dissolving.forEach((el, idx) => {
    if (!supportsAnimate(el)) return;
    el.animate(
      [
        { opacity: 0, transform: "translate3d(0, -5px, 0) scale(0.92)", filter: "blur(4px)" },
        { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)", filter: "blur(0px)" },
      ],
      {
        duration: 210,
        delay: 20 + Math.round(idx * stepDelay),
        easing: SPRING_EASE,
        fill: "backwards",
      },
    );
  });

  // Bloom green additions & amber anchors back from neutral ink
  const bodyColor = getComputedStyle(doc).color;
  for (const el of inks) {
    if (!supportsAnimate(el)) continue;
    const cs = getComputedStyle(el);
    el.animate(
      [
        { backgroundColor: "rgba(0, 0, 0, 0)", color: bodyColor },
        { backgroundColor: cs.backgroundColor, color: cs.color },
      ],
      { duration: dur, easing: SPRING_EASE },
    );
  }

  const hAnim = animateHeight(containerEl, startHeight, endHeight, dur);

  await wait(dur + 40);
  if (annoEpochMap.get(containerEl) !== epoch || !containerEl.isConnected) return false;

  hAnim?.cancel();
  containerEl.style.height = "";
  containerEl.style.overflow = "";
  // Restore pristine semantic HTML once animation completes
  containerEl.innerHTML = annotatedHtml;
  return true;
}

