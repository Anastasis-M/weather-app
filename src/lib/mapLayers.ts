import {
  GridFactory,
  defaultOmProtocolSettings,
  domainOptions,
  getColorScale,
  omProtocol,
  updateCurrentBounds,
  type OmProtocolSettings,
  type RenderableColorScale,
} from "@openmeteo/weather-map-layer";
import ImageTileSource, {
  type Loader as ImageTileLoader,
} from "ol/source/ImageTile.js";
import XYZ from "ol/source/XYZ.js";

const SPATIAL_CDN = "https://openmeteo.s3.amazonaws.com/data_spatial";

export type MapLayerKind = "precipitation";

const VARIABLES: Record<MapLayerKind, string> = {
  precipitation: "precipitation",
};

export type Bounds = [west: number, south: number, east: number, north: number];

export type MapFrame = {
  time: Date;
  validTimeIndex: number;
};

export type FrameSet = {
  domain: string;
  frames: MapFrame[];
  nowIndex: number;
};


type Model = {
  domain: string;
  label: string;
  coverage: Bounds | "global";
};

const REGIONAL_MARGIN_DEG = 0.5;
const FAILED_MODEL_RETRY_MS = 10 * 60 * 1000;
const MAX_RUN_AGE_MS = 24 * 60 * 60 * 1000;

function gridBounds(domain: string): Bounds | null {
  const option = domainOptions.find((d) => d.value === domain);
  if (!option) return null;
  try {
    return GridFactory.create(option.grid, null).getBounds() as Bounds;
  } catch {
    return null;
  }
}

function regionalModel(domain: string, label: string): Model[] {
  const bounds = gridBounds(domain);
  return bounds ? [{ domain, label, coverage: bounds }] : [];
}

function globalModel(domain: string, label: string): Model {
  return { domain, label, coverage: "global" };
}

const MODELS: Model[] = [
  ...regionalModel("dwd_icon_eu", "DWD ICON-EU · ~7 km"),
  ...regionalModel(
    "meteofrance_arpege_europe",
    "Météo-France ARPEGE Europe · ~11 km",
  ),
  globalModel("dwd_icon", "DWD ICON · ~11 km"),
  globalModel("ncep_gfs013", "NOAA GFS · ~13 km"),
  globalModel(
    "meteofrance_arpege_world025",
    "Météo-France ARPEGE World · ~25 km",
  ),
  globalModel("ecmwf_ifs025", "ECMWF IFS · ~25 km"),
];

export function modelLabel(domain: string): string | null {
  return MODELS.find((m) => m.domain === domain)?.label ?? null;
}

const failedAt = new Map<string, number>();

function recentlyFailed(domain: string): boolean {
  const at = failedAt.get(domain);
  return at !== undefined && Date.now() - at < FAILED_MODEL_RETRY_MS;
}

export function forgetModelFailures(): void {
  failedAt.clear();
}

function covers(model: Model, [w, s, e, n]: Bounds, current?: string): boolean {
  if (model.coverage === "global") return true;
  const [rw, rs, re, rn] = model.coverage;
  const margin = current === model.domain ? 0 : REGIONAL_MARGIN_DEG;
  return (
    w >= rw + margin && s >= rs + margin && e <= re - margin && n <= rn - margin
  );
}

export function modelChain(view: Bounds, current?: string): string[] {
  return MODELS.filter(
    (m) => covers(m, view, current) && !recentlyFailed(m.domain),
  ).map((m) => m.domain);
}

export function viewportAround(latitude: number, longitude: number): Bounds {
  return [longitude - 3, latitude - 2, longitude + 3, latitude + 2];
}


const BOUNDS_PAD = 0.25;

function padded([w, s, e, n]: Bounds): Bounds {
  const dx = (e - w) * BOUNDS_PAD;
  const dy = (n - s) * BOUNDS_PAD;
  const west = w - dx;
  const east = e + dx;
  if (east - west >= 360)
    return [-180, Math.max(s - dy, -90), 180, Math.min(n + dy, 90)];
  return [west, Math.max(s - dy, -90), east, Math.min(n + dy, 90)];
}

export function syncDataBounds(view: Bounds): void {
  updateCurrentBounds(padded(view));
}


export const PRECIP_SCALE: RenderableColorScale = (() => {
  const stock = getColorScale(VARIABLES.precipitation, true);
  if (stock.type !== "breakpoint") return stock;
  const lowAlpha: Record<number, number> = { 1: 0.1, 2: 0.28 };
  return {
    ...stock,
    colors: stock.colors.map((c, i) =>
      i in lowAlpha ? ([c[0], c[1], c[2], lowAlpha[i]] as const) : c,
    ),
  } as RenderableColorScale;
})();

const OM_PROTOCOL_SETTINGS: OmProtocolSettings = {
  ...defaultOmProtocolSettings,
  colorScales: {
    ...defaultOmProtocolSettings.colorScales,
    [VARIABLES.precipitation]: PRECIP_SCALE,
  },
};


const FRAME_WINDOW_PAST_MS = 2 * 60 * 60 * 1000;
const FRAME_WINDOW_MAX = 48;

export async function fetchFrames(
  kind: MapLayerKind,
  domain: string,
): Promise<FrameSet> {
  try {
    return await loadFrames(kind, domain);
  } catch (err) {
    failedAt.set(domain, Date.now());
    throw err;
  }
}

async function loadFrames(
  kind: MapLayerKind,
  domain: string,
): Promise<FrameSet> {
  const r = await fetch(
    `${SPATIAL_CDN}/${domain}/latest.json?variable=${VARIABLES[kind]}`,
  );
  if (!r.ok) throw new Error("map_unavailable");
  const meta: unknown = await r.json();
  if (!isRunMeta(meta) || !meta.variables.includes(VARIABLES[kind]))
    throw new Error("map_unavailable");

  const now = Date.now();
  const runAge = now - Date.parse(meta.reference_time);
  if (!(runAge < MAX_RUN_AGE_MS)) throw new Error("map_stale");

  const cutoff = now - FRAME_WINDOW_PAST_MS;
  const frames: MapFrame[] = meta.valid_times
    .map((iso, validTimeIndex) => ({ time: new Date(iso), validTimeIndex }))
    .filter((f) => f.time.getTime() >= cutoff)
    .slice(0, FRAME_WINDOW_MAX);
  if (!frames.length) throw new Error("map_stale");

  return { domain, frames, nowIndex: nearestFrame(frames, now) };
}

type RunMeta = {
  reference_time: string;
  valid_times: string[];
  variables: string[];
};

function isRunMeta(meta: unknown): meta is RunMeta {
  if (typeof meta !== "object" || meta === null) return false;
  const m = meta as Record<string, unknown>;
  const strings = (v: unknown) =>
    Array.isArray(v) && v.every((s) => typeof s === "string");
  return (
    typeof m.reference_time === "string" &&
    strings(m.valid_times) &&
    strings(m.variables)
  );
}

export function nearestFrame(frames: MapFrame[], epochMs: number): number {
  let best = 0;
  for (let i = 1; i < frames.length; i++) {
    if (
      Math.abs(frames[i].time.getTime() - epochMs) <
      Math.abs(frames[best].time.getTime() - epochMs)
    ) {
      best = i;
    }
  }
  return best;
}


const MAX_DATA_ZOOM = 12;

function tileUrl(
  kind: MapLayerKind,
  domain: string,
  frame: MapFrame,
  z: number,
  x: number,
  y: number,
): string {
  return (
    `om://${SPATIAL_CDN}/${domain}/latest.json` +
    `?variable=${VARIABLES[kind]}` +
    `&time_step=valid_times_${frame.validTimeIndex}` +
    `&interpolation=monotone` +
    `&color_blend=true` +
    `&dark=true/${z}/${x}/${y}`
  );
}

let emptyTile: HTMLCanvasElement | undefined;
function emptyTileImage(): HTMLCanvasElement {
  if (!emptyTile) {
    emptyTile = document.createElement("canvas");
    emptyTile.width = emptyTile.height = 1;
  }
  return emptyTile;
}

export function weatherSource(): ImageTileSource {
  return new ImageTileSource({
    transition: 0,
    tileSize: 512,
    maxZoom: MAX_DATA_ZOOM,
    loader: async () => emptyTileImage(),
  });
}

type Repointable = {
  setLoader(loader: ImageTileLoader): void;
  setKey(key: string): void;
};

export function showFrame(
  source: ImageTileSource,
  kind: MapLayerKind,
  domain: string,
  frame: MapFrame,
): void {
  const target = source as unknown as Repointable;
  target.setLoader(async (z, x, y, { signal }) => {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener("abort", onAbort, { once: true });

    try {
      const res = await omProtocol(
        { url: tileUrl(kind, domain, frame, z, x, y), type: "image" },
        ctrl,
        OM_PROTOCOL_SETTINGS,
      );
      const data = res?.data;
      if (data instanceof ImageBitmap) return data;
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      return emptyTileImage();
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  });
  target.setKey(frameKey(domain, frame));
}

export function frameKey(domain: string, frame: MapFrame): string {
  return `${domain}:${frame.validTimeIndex}`;
}


export function basemapSource(): XYZ {
  return new XYZ({
    url:
      "https://services.arcgisonline.com/ArcGIS/rest/services/Canvas" +
      "/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
    crossOrigin: "anonymous",
    transition: 0,
    maxZoom: 23,
  });
}

export const MAP_ATTRIBUTION = [
  {
    label: "Esri",
    href: "https://www.esri.com/en-us/legal/terms/full-master-agreement",
  },
  { label: "OpenStreetMap", href: "https://www.openstreetmap.org/copyright" },
  { label: "Open-Meteo", href: "https://open-meteo.com/" },
];
