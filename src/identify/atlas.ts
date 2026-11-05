import type { Feature } from '../ogc/types.js';
import type { IdentifyPoint, IdentifyQuery } from './identify.js';

export interface AtlasDataset {
    url: string;
    dataset: string;
}

export interface AtlasIdentifyOptions {
    resolve: (layerId: string) => AtlasDataset | null | undefined;
    fetch?: (input: string, init?: RequestInit) => Promise<Response>;
    headers?: Record<string, string> | (() => Record<string, string>);
    limit?: number;
}

const RADIUS = 6378137;
const GEOGRAPHIC = new Set(['EPSG:4326', 'CRS:84', 'OGC:CRS84']);
const MERCATOR = new Set(['EPSG:3857', 'EPSG:900913']);

const toMercator = (lon: number, lat: number): [number, number] => [
    (lon * Math.PI * RADIUS) / 180,
    Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) * RADIUS,
];

const toLonLat = (x: number, y: number): [number, number] => [
    (x / RADIUS) * (180 / Math.PI),
    (2 * Math.atan(Math.exp(y / RADIUS)) - Math.PI / 2) * (180 / Math.PI),
];

const clickBox = (at: IdentifyPoint, tolerance: number): [number, number, number, number] | null => {
    const crs = at.crs ?? 'EPSG:3857';
    const half = tolerance * at.resolution;
    const [lon, lat] = at.coordinate;
    if (GEOGRAPHIC.has(crs)) return [lon - half, lat - half, lon + half, lat + half];
    if (!MERCATOR.has(crs)) return null;
    const [x, y] = toMercator(lon, lat);
    return [...toLonLat(x - half, y - half), ...toLonLat(x + half, y + half)];
};

const round = (value: number): string => String(Math.round(value * 1e7) / 1e7);

export const atlasIdentify = (options: AtlasIdentifyOptions): IdentifyQuery => async (layerId, at, tolerance) => {
    const target = options.resolve(layerId);
    if (!target) return undefined;
    const box = clickBox(at, tolerance);
    if (!box) return null;
    const limit = options.limit ?? 11;
    const base = `${target.url.replace(/\/+$/, '')}/datasets/${encodeURIComponent(target.dataset)}/items`;
    const url = `${base}?bbox=${box.map(round).join(',')}&limit=${limit}`;
    const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    const headers = typeof options.headers === 'function' ? options.headers() : options.headers;
    const response = await fetcher(url, headers ? { headers } : {});
    if (!response.ok) throw new Error(`Atlas identify failed with HTTP ${response.status}`);
    const page = await response.json() as { features?: Feature[] };
    if (!Array.isArray(page.features)) throw new Error('Atlas identify returned no features');
    return page.features;
};
