import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { chooseFilm, chooseVariant, fitFrame, toFrame, type Box } from "./plan";
import { LogoStage, webglReady } from "./stage";

/**
 * The first-run intro: the film, then the logo it ends on, live under the pointer. The first click
 * or key press, at any point, goes to the app. Under reduced motion or a data-saving connection it
 * is the logo alone, still. Whatever fails (the film, WebGL, the network) the visitor is left with
 * something to click, and never with a blocked app: the worst case is the plain still.
 */
const ASSETS = { field: "/intro/field.bin", plate: "/intro/plate.webp", matcap: "/intro/matcap.webp" };
const STILL = "/intro/still.webp";
/** The film's first frame, on screen from the start: a large film can take seconds to arrive. */
const POSTER = "/intro/poster.webp";
/** Milliseconds the film may take to show its first frame before the logo takes over. */
const FILM_PATIENCE = 6000;

type Phase = "film" | "logo" | "leaving";

function environment() {
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return {
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    saveData: conn?.saveData === true,
    slowNetwork: conn?.effectiveType === "2g" || conn?.effectiveType === "slow-2g",
  };
}

export function Intro(props: { onDone: () => void }) {
  const variant = useMemo(() => chooseVariant(environment()), []);
  const [phase, setPhase] = useState<Phase>(variant === "film" ? "film" : "logo");
  const [box, setBox] = useState<Box>(() => fitFrame(innerWidth, innerHeight));
  const [live, setLive] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const stage = useRef<LogoStage | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const boxRef = useRef(box);
  boxRef.current = box;
  const button = useRef<HTMLButtonElement>(null);
  const film = useMemo(() => chooseFilm(box.height, devicePixelRatio), []);

  // Loads the stage behind the film, so the logo is ready the moment the film ends.
  useEffect(() => {
    if (!canvas.current || !webglReady()) return;
    let gone = false;
    try {
      const s = new LogoStage(canvas.current, ASSETS, variant === "still");
      stage.current = s;
      s.ready
        .then(() => {
          if (gone) return;
          s.layout(boxRef.current, innerWidth, innerHeight, devicePixelRatio);
          setLive(true);
        })
        .catch(() => {
          // Without the stage, the still stands in for it.
          stage.current = null;
        });
      return () => {
        gone = true;
        s.dispose();
        stage.current = null;
      };
    } catch {
      stage.current = null;
    }
  }, [variant]);

  useEffect(() => {
    const onResize = () => {
      const b = fitFrame(innerWidth, innerHeight);
      setBox(b);
      stage.current?.layout(b, innerWidth, innerHeight, devicePixelRatio);
    };
    addEventListener("resize", onResize);
    return () => removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (phase === "logo" && live && variant === "film") stage.current?.start();
  }, [phase, live, variant]);

  useEffect(() => {
    button.current?.focus({ preventScroll: true });
  }, []);

  // A film that cannot start (blocked, stalled, undecodable) gives way to the logo.
  useEffect(() => {
    if (variant !== "film") return;
    const v = video.current;
    if (!v) return;
    v.muted = true;
    v.defaultMuted = true;
    const skip = () => setPhase((p) => (p === "film" ? "logo" : p));
    // The film is H.264 (High profile). WebKitGTK plays it through GStreamer, and a Linux PC without an
    // H.264 decoder (gst-libav, openh264 or VA-API) cannot: go straight to the logo instead of waiting.
    if (v.canPlayType('video/mp4; codecs="avc1.640033"') === "") {
      skip();
      return;
    }
    const timer = setTimeout(() => {
      if (v.currentTime === 0) skip();
    }, FILM_PATIENCE);
    v.play().catch(skip);
    return () => clearTimeout(timer);
  }, [variant]);

  const leave = () => {
    if (phaseRef.current === "leaving") return;
    setPhase("leaving");
    setTimeout(props.onDone, 420);
  };
  const leaveRef = useRef(leave);
  leaveRef.current = leave;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") leaveRef.current();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  const onMove = (e: PointerEvent) => {
    if (phaseRef.current !== "logo") return;
    const p = toFrame(boxRef.current, e.clientX, e.clientY);
    stage.current?.pointer(p.x, p.y);
  };

  const frameStyle = `left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px`;
  const showStage = live && phase !== "film";
  // The window sees the frame's edges only when the frame has shrunk to keep the logo whole.
  const inset = box.left > 0.5 || box.top > 0.5 || box.left + box.width < innerWidth - 0.5 || box.top + box.height < innerHeight - 0.5;

  return (
    <div class={`intro${phase === "leaving" ? " leaving" : ""}`} data-phase={phase}>
      <div class={`intro-frame${inset ? " inset" : ""}`} style={frameStyle}>
        {variant === "film" ? (
          <video
            ref={video}
            class="intro-film"
            src={film.src}
            poster={POSTER}
            muted
            playsInline
            preload="auto"
            aria-hidden="true"
            onEnded={() => setPhase((p) => (p === "film" ? "logo" : p))}
            onError={() => setPhase((p) => (p === "film" ? "logo" : p))}
          />
        ) : null}
        {(variant === "still" || !live) && phase !== "film" ? <img class="intro-still" src={STILL} alt="" /> : null}
      </div>
      <canvas ref={canvas} class={`intro-stage${showStage ? " on" : ""}`} aria-hidden="true" />
      <button
        ref={button}
        type="button"
        class="intro-enter"
        aria-label="Enter MachLume Studio"
        onClick={leave}
        onPointerMove={onMove}
        onPointerLeave={() => stage.current?.pointerGone()}
        onPointerCancel={() => stage.current?.pointerGone()}
      >
        <span class={`intro-hint${phase === "logo" ? " on" : ""}`} aria-hidden="true">
          {matchMedia("(hover: none)").matches ? "Tap to enter" : "Click anywhere to enter"}
        </span>
      </button>
    </div>
  );
}
