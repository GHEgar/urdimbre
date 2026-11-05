export type AtlasScalar = string | number | boolean;

export type AtlasComparison = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'ilike';

export interface AtlasPolygon {
    type: 'Polygon';
    coordinates: number[][][];
}

export type AtlasPredicate =
    | { op: AtlasComparison; field: string; value: AtlasScalar }
    | { op: 'in'; field: string; value: AtlasScalar[] }
    | { op: 'is_null' | 'is_not_null'; field: string }
    | { op: 'and' | 'or'; args: AtlasPredicate[] }
    | { op: 'not'; arg: AtlasPredicate }
    | { op: 'intersects' | 'within'; geometry: AtlasPolygon };

export interface AtlasFilterOptions {
    idField?: string | null;
}

export class CqlTranslationError extends Error {
    override name = 'CqlTranslationError';
}

type Node = AtlasPredicate | boolean;
type Token = { kind: 'word' | 'name' | 'string' | 'number' | 'symbol'; text: string };

const TOKEN = /\s*(?:'((?:[^']|'')*)'|"((?:[^"]|"")*)"|(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(<>|!=|<=|>=|[(),=<>]))/y;

const tokenize = (text: string): Token[] => {
    const tokens: Token[] = [];
    TOKEN.lastIndex = 0;
    while (TOKEN.lastIndex < text.length) {
        if (/^\s*$/.test(text.slice(TOKEN.lastIndex))) break;
        const at = TOKEN.lastIndex;
        const match = TOKEN.exec(text);
        if (!match) throw new CqlTranslationError(`Unexpected text at ${at}`);
        const [, string, name, number, word, symbol] = match;
        if (string !== undefined) tokens.push({ kind: 'string', text: string.replace(/''/g, "'") });
        else if (name !== undefined) tokens.push({ kind: 'name', text: name.replace(/""/g, '"') });
        else if (number !== undefined) tokens.push({ kind: 'number', text: number });
        else if (word !== undefined) tokens.push({ kind: 'word', text: word });
        else tokens.push({ kind: 'symbol', text: symbol as string });
    }
    return tokens;
};

const COMPARISONS: Record<string, AtlasComparison> = { '=': 'eq', '<>': 'ne', '!=': 'ne', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' };
const MERCATOR = 6378137;
const GEOGRAPHIC = new Set(['EPSG:4326', 'CRS:84', 'OGC:CRS84', 'URN:OGC:DEF:CRS:EPSG::4326']);
const WEB_MERCATOR = new Set(['EPSG:3857', 'EPSG:900913', 'URN:OGC:DEF:CRS:EPSG::3857']);

const group = (op: 'and' | 'or', nodes: Node[]): Node => {
    const neutral = op === 'and';
    if (nodes.some(node => node === !neutral)) return !neutral;
    const args = nodes.filter((node): node is AtlasPredicate => typeof node !== 'boolean');
    if (args.length === 0) return neutral;
    return args.length === 1 ? args[0] as AtlasPredicate : { op, args };
};

const negate = (node: Node): Node => (typeof node === 'boolean' ? !node : { op: 'not', arg: node });

const toLonLat = ([x, y]: [number, number]): [number, number] => [
    (x / MERCATOR) * (180 / Math.PI),
    (2 * Math.atan(Math.exp(y / MERCATOR)) - Math.PI / 2) * (180 / Math.PI),
];

class Parser {
    private index = 0;

    constructor(private readonly tokens: Token[], private readonly options: AtlasFilterOptions) {}

    parse(): Node {
        const node = this.or();
        if (this.index < this.tokens.length) this.fail();
        return node;
    }

    private peek(): Token | undefined {
        return this.tokens[this.index];
    }

    private fail(): never {
        const token = this.peek();
        throw new CqlTranslationError(token ? `Unsupported CQL near "${token.text}"` : 'Unexpected end of CQL');
    }

    private accept(text: string): boolean {
        const token = this.peek();
        if (!token || (token.kind !== 'word' && token.kind !== 'symbol') || token.text.toUpperCase() !== text) return false;
        this.index += 1;
        return true;
    }

    private expect(text: string): void {
        if (!this.accept(text)) this.fail();
    }

    private or(): Node {
        const nodes = [this.and()];
        while (this.accept('OR')) nodes.push(this.and());
        return group('or', nodes);
    }

    private and(): Node {
        const nodes = [this.not()];
        while (this.accept('AND')) nodes.push(this.not());
        return group('and', nodes);
    }

    private not(): Node {
        return this.accept('NOT') ? negate(this.not()) : this.primary();
    }

    private primary(): Node {
        if (this.accept('(')) {
            const node = this.or();
            this.expect(')');
            return node;
        }
        if (this.accept('INCLUDE')) return true;
        if (this.accept('EXCLUDE')) return false;
        if (this.accept('BBOX')) return this.bbox();
        if (this.accept('IN')) {
            const field = this.options.idField;
            if (!field) throw new CqlTranslationError('Feature id filters need an idField');
            return { op: 'in', field, value: this.list() };
        }
        return this.condition(this.field());
    }

    private field(): string {
        const token = this.peek();
        if (!token || (token.kind !== 'word' && token.kind !== 'name')) this.fail();
        this.index += 1;
        return token.text;
    }

    private condition(field: string): Node {
        const token = this.peek();
        const comparison = token?.kind === 'symbol' ? COMPARISONS[token.text] : undefined;
        if (comparison) {
            this.index += 1;
            return { op: comparison, field, value: this.literal() };
        }
        if (this.accept('IS')) {
            const negated = this.accept('NOT');
            this.expect('NULL');
            return { op: negated ? 'is_not_null' : 'is_null', field };
        }
        const negated = this.accept('NOT');
        const like = this.accept('LIKE') ? 'like' : this.accept('ILIKE') ? 'ilike' : null;
        let node: Node;
        if (like) {
            const op = like;
            const value = this.literal();
            if (typeof value !== 'string') this.fail();
            node = { op, field, value };
        } else if (this.accept('IN')) {
            node = { op: 'in', field, value: this.list() };
        } else if (this.accept('BETWEEN')) {
            const low = this.literal();
            this.expect('AND');
            node = { op: 'and', args: [{ op: 'gte', field, value: low }, { op: 'lte', field, value: this.literal() }] };
        } else {
            this.fail();
        }
        return negated ? negate(node) : node;
    }

    private literal(): AtlasScalar {
        const token = this.peek();
        if (!token) this.fail();
        this.index += 1;
        if (token.kind === 'string') return token.text;
        if (token.kind === 'number') return Number(token.text);
        if (token.kind === 'word' && /^(TRUE|FALSE)$/i.test(token.text)) return token.text.toUpperCase() === 'TRUE';
        this.index -= 1;
        this.fail();
    }

    private list(): AtlasScalar[] {
        this.expect('(');
        const values = [this.literal()];
        while (this.accept(',')) values.push(this.literal());
        this.expect(')');
        return [...new Set(values)];
    }

    private bbox(): Node {
        this.expect('(');
        this.field();
        const numbers: number[] = [];
        for (let i = 0; i < 4; i += 1) {
            this.expect(',');
            const value = this.literal();
            if (typeof value !== 'number') this.fail();
            numbers.push(value);
        }
        const srs = this.accept(',') ? String(this.literal()).toUpperCase() : 'EPSG:4326';
        this.expect(')');
        if (!GEOGRAPHIC.has(srs) && !WEB_MERCATOR.has(srs)) throw new CqlTranslationError(`Unsupported BBOX CRS ${srs}`);
        const [minX, minY, maxX, maxY] = numbers as [number, number, number, number];
        const corners: [number, number][] = [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY], [minX, minY]];
        const ring = WEB_MERCATOR.has(srs) ? corners.map(toLonLat) : corners;
        return { op: 'intersects', geometry: { type: 'Polygon', coordinates: [ring] } };
    }
}

export const toAtlasFilter = (cql: string | null | undefined, options: AtlasFilterOptions = {}): AtlasPredicate | null | false => {
    const text = cql?.trim();
    if (!text) return null;
    const node = new Parser(tokenize(text), options).parse();
    return node === true ? null : node;
};
