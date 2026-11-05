import { describe, expect, it } from 'vitest';
import { and, bbox, between, inList, not, or, CqlTranslationError, toAtlasFilter } from '../src/cql/index.js';

describe('toAtlasFilter', () => {
    it('returns null without a filter and false when nothing can match', () => {
        expect(toAtlasFilter(null)).toBeNull();
        expect(toAtlasFilter('  INCLUDE ')).toBeNull();
        expect(toAtlasFilter('EXCLUDE')).toBe(false);
        expect(toAtlasFilter(and('a = 1', 'EXCLUDE'))).toBe(false);
        expect(toAtlasFilter(or('a = 1', 'INCLUDE'))).toBeNull();
        expect(toAtlasFilter('NOT (EXCLUDE)')).toBeNull();
    });

    it('translates comparisons, lists, nulls and ranges', () => {
        expect(toAtlasFilter("name = 'O''Higgins'")).toEqual({ op: 'eq', field: 'name', value: "O'Higgins" });
        expect(toAtlasFilter('"año fiscal" <> -1.5e2')).toEqual({ op: 'ne', field: 'año fiscal', value: -150 });
        expect(toAtlasFilter('activo = TRUE')).toEqual({ op: 'eq', field: 'activo', value: true });
        expect(toAtlasFilter(inList('rank', [1, 2, 2]))).toEqual({ op: 'in', field: 'rank', value: [1, 2] });
        expect(toAtlasFilter('x NOT IN (1)')).toEqual({ op: 'not', arg: { op: 'in', field: 'x', value: [1] } });
        expect(toAtlasFilter('x IS NOT NULL')).toEqual({ op: 'is_not_null', field: 'x' });
        expect(toAtlasFilter(between('p', 9, 3))).toEqual({
            op: 'and', args: [{ op: 'gte', field: 'p', value: 3 }, { op: 'lte', field: 'p', value: 9 }],
        });
    });

    it('keeps LIKE patterns and boolean structure', () => {
        const cql = or("nombre ILIKE '%50\\%%'", not(and('a >= 1', "b LIKE 'x%'")));
        expect(toAtlasFilter(cql)).toEqual({
            op: 'or',
            args: [
                { op: 'ilike', field: 'nombre', value: '%50\\%%' },
                { op: 'not', arg: { op: 'and', args: [{ op: 'gte', field: 'a', value: 1 }, { op: 'like', field: 'b', value: 'x%' }] } },
            ],
        });
    });

    it('maps feature id lists to the id field', () => {
        expect(toAtlasFilter("IN ('7', '9')", { idField: 'fid' })).toEqual({ op: 'in', field: 'fid', value: ['7', '9'] });
        expect(() => toAtlasFilter("IN ('7')")).toThrow(CqlTranslationError);
    });

    it('turns geographic and web mercator boxes into polygons', () => {
        expect(toAtlasFilter(bbox('geom', [-104, 20, -102, 22]))).toEqual({
            op: 'intersects',
            geometry: { type: 'Polygon', coordinates: [[[-104, 20], [-102, 20], [-102, 22], [-104, 22], [-104, 20]]] },
        });
        const mercator = toAtlasFilter(bbox('geom', [0, 0, 20037508.342789244, 0], 'EPSG:3857'));
        const ring = mercator && 'geometry' in mercator ? mercator.geometry.coordinates[0] : [];
        expect(ring?.[1]?.[0]).toBeCloseTo(180, 9);
        expect(() => toAtlasFilter(bbox('geom', [0, 0, 1, 1], 'EPSG:32613'))).toThrow(/CRS/);
    });

    it('rejects what Atlas cannot express', () => {
        for (const cql of ['DWITHIN(geom, POINT(1 2), 10, meters)', 'a = 1 AND', "strToLower(a) = 'x'", 'a = b', 'a LIKE 1', '(a = 1']) {
            expect(() => toAtlasFilter(cql), cql).toThrow(CqlTranslationError);
        }
    });
});
