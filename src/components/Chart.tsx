import { createEffect, onCleanup, onMount } from "solid-js";
import { formatSpeed } from "../lib/util";

/** Live dual-series area chart on a canvas (no chart library: ~2 KB). */
export function TrafficChart(props: { up: number[]; down: number[]; theme: string }) {
  let canvas: HTMLCanvasElement | undefined;
  let w = 0;
  let h = 0;
  let scale = 1; // animated y-max
  let raf = 0;

  const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#888";

  const resize = () => {
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    w = r.width;
    h = r.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.getContext("2d")!.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  };

  const niceMax = (v: number) => {
    const min = 64 * 1024;
    if (v <= min) return min;
    const p = Math.pow(2, Math.ceil(Math.log2(v)));
    return p;
  };

  const path = (ctx: CanvasRenderingContext2D, data: number[], max: number) => {
    const n = data.length;
    const step = w / (n - 1);
    const pad = 6;
    const y = (v: number) => h - pad - (Math.min(v, max) / max) * (h - pad * 2);
    ctx.beginPath();
    ctx.moveTo(0, y(data[0]));
    for (let i = 1; i < n; i++) {
      const x0 = (i - 1) * step;
      const x1 = i * step;
      const cx = (x0 + x1) / 2;
      ctx.bezierCurveTo(cx, y(data[i - 1]), cx, y(data[i]), x1, y(data[i]));
    }
  };

  const draw = () => {
    if (!canvas || !w) return;
    const ctx = canvas.getContext("2d")!;
    ctx.clearRect(0, 0, w, h);
    const target = niceMax(Math.max(...props.up, ...props.down, 1) * 1.15);
    scale = scale === 1 ? target : scale + (target - scale) * 0.25;
    if (Math.abs(scale - target) > target * 0.01) raf = requestAnimationFrame(draw);
    const max = scale;

    // grid
    ctx.strokeStyle = css("--line");
    ctx.lineWidth = 1;
    ctx.fillStyle = css("--text-3");
    ctx.font = "10.5px " + css("--font");
    for (let i = 1; i <= 3; i++) {
      const gy = Math.round((h / 4) * i) + 0.5;
      ctx.beginPath();
      ctx.setLineDash([3, 4]);
      ctx.moveTo(0, gy);
      ctx.lineTo(w, gy);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.direction = "ltr";
    ctx.textAlign = "left";
    ctx.fillText(formatSpeed(max), 4, 12);

    const series: [number[], string][] = [
      [props.down, css("--down")],
      [props.up, css("--up")],
    ];
    for (const [data, color] of series) {
      path(ctx, data, max);
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, hexA(color, 0.32));
      g.addColorStop(1, hexA(color, 0));
      ctx.fillStyle = g;
      ctx.fill();
      path(ctx, data, max);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.stroke();
    }
  };

  onMount(() => {
    const ro = new ResizeObserver(resize);
    ro.observe(canvas!);
    onCleanup(() => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    });
  });

  createEffect(() => {
    props.up;
    props.down;
    props.theme;
    cancelAnimationFrame(raf);
    draw();
  });

  return <canvas ref={canvas} class="chart" />;
}

function hexA(color: string, a: number): string {
  const c = color.replace("#", "");
  if (c.length !== 6) return color;
  const n = parseInt(c, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
