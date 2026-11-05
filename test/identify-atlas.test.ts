import { describe, expect, it } from 'vitest';
import { atlasIdentify } from '../src/identify/index.js';
import type { IdentifyPoint } from '../src/identify/index.js';

const at = (coordinate: [number, number], crs?: string): IdentifyPoint => ({
    coordinate, pixel: [10, 10], resolution: 2, size: [100, 100], bbox: [0, 0, 1, 1], ...(crs ? { crs } : {}),
});

const serve = (status = 200) => {
    const urls: string[] = [];
    const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
        urls.push(`${url} ${JSON.stringify(init?.headers ?? null)}`);
        return Response.json({ type: 'FeatureCollection', features: [{ type: 'Feature', id: 1, geometry: null, properties: { a: 1 } }] }, { status });
    };
    return { urls, fetch };
};

describe('atlasIdentify', () => {
    it('asks items for a box around the lon/lat of the click', async () => {
        const { urls, fetch } = serve();
        const query = atlasIdentify({ resolve: id => (id === 'estados' ? { url: '/atlas/api/v1/', dataset: 'estados' } : null), fetch, headers: () => ({ Authorization: 'Bearer t' }) });
        const features = await query('estados', at([0, 0]), 5);
        expect(features?.[0]?.properties).toEqual({ a: 1 });
        expect(urls[0]).toBe('/atlas/api/v1/datasets/estados/items?bbox=-0.0000898,-0.0000898,0.0000898,0.0000898&limit=11 {"Authorization":"Bearer t"}');
        await query('estados', at([-103, 20], 'EPSG:4326'), 1);
        expect(urls[1]).toContain('bbox=-105,18,-101,22&limit=11');
        await query('estados', { ...at([-99, 31]), resolution: 4892 }, 5);
        const caja = new URL(urls[2] as string, 'http://x').searchParams.get('bbox')?.split(',').map(Number) ?? [];
        expect((caja[0] as number) + (caja[2] as number)).toBeCloseTo(-198, 4);
        expect(caja[1]).toBeLessThan(31);
        expect(caja[3]).toBeGreaterThan(31);
        expect((caja[2] as number) - (caja[0] as number)).toBeCloseTo(0.4394, 3);
    });

    it('skips other layers, refuses unknown projections and reports HTTP errors', async () => {
        const { fetch } = serve(503);
        const query = atlasIdentify({ resolve: id => (id === 'a' ? { url: '/atlas', dataset: 'a' } : undefined), fetch });
        await expect(query('b', at([0, 0]), 5)).resolves.toBeUndefined();
        await expect(query('a', at([0, 0], 'EPSG:32613'), 5)).resolves.toBeNull();
        await expect(query('a', at([0, 0]), 5)).rejects.toThrow(/503/);
    });
});
