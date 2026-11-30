/**
 * Comparing data between two queries (two databases, or two tables of one): see CSDataCompare.
 *
 *   Then the database query "SRC_ORDERS" on "SOURCE" should match the query "TGT_ORDERS" on "TARGET" by "order_id"
 *   Then the database query "SRC_ORDERS" on "SOURCE" should match the query "TGT_ORDERS" on "TARGET" with:
 *     | keys      | order_id, line_no            |
 *     | ignore    | loaded_at                    |
 *     | map       | amount = total_amount        |
 *     | tolerance | 0.01                         |
 *   Then the database vital checks of "SRC_ORDERS" on "SOURCE" should match "TGT_ORDERS" on "TARGET"
 *   Then the database vital checks of "SRC_ORDERS" on "SOURCE" should match "TGT_ORDERS" on "TARGET" with:
 *     | checks | count, nulls, sum |
 *   The same table in two environments of the project (each with its own DB_ORDERS_* settings):
 *   Then the database query "ORDERS" on "ORDERS_DB" in "qa" should match the query "ORDERS" on "ORDERS_DB" in "uat" by "order_id"
 *
 * Only reads: a query that changes data is refused before it runs.
 * A query is SQL or a DB_QUERY_<NAME> key of the configuration (as every database step); "on" names the
 * connection (DB_<ALIAS>_…). The step fails with the differences (the first ones) and logs the comparison.
 */
import { CSBDDStepDef } from '../../bdd/CSStepRegistry';
import { CSDBUtils } from '../../database/utils/CSDBUtils';
import { CSReporter } from '../../reporter/CSReporter';
import { compareOptionsFrom, compareRows, compareVitals, CompareOptions, DATE_PRECISIONS, describeComparison, ignoreRule, showValue, VITAL_CHECKS, VitalCheck } from '../../database/compare/CSDataCompare';
import { CSConfigurationManager } from '../../core/CSConfigurationManager';

/** A side of a comparison: its query, connection and (optionally) environment of the project. */
interface Side { query: string; alias: string; env?: string }

/** A comparison only reads: a query that changes data (or objects) is refused before it runs, in any environment. */
const CHANGE = /^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*(insert|update|delete|merge|upsert|replace|drop|alter|create|truncate|grant|revoke|exec|execute|call|begin|declare)\b/i;

/**
 * The project's rules for every comparison (config): DB_COMPARE_IGNORE (columns or patterns left out: *_at, audit_*,
 * orders.notes) and DB_COMPARE_DATES (exact, second, minute, day); a step's own options add to them.
 */
function projectRules<T extends CompareOptions>(o: T): T {
    const cfg = CSConfigurationManager.getInstance();
    const ignore = cfg.get('DB_COMPARE_IGNORE', '').split(',').map((x) => x.trim()).filter(Boolean);
    const dates = cfg.get('DB_COMPARE_DATES', '').trim().toLowerCase();
    return { ...o, ignore: [...ignore, ...(o.ignore ?? [])], ...(o.dates === undefined && DATE_PRECISIONS.includes(dates as never) ? { dates: dates as CompareOptions['dates'] } : {}) };
}

const rowsOf = async (s: Side) => {
    const sql = await CSDBUtils.resolveQueryFor(s.query, s.env);
    const m = CHANGE.exec(sql);
    if (m) throw new Error(`The query ${s.query}${s.env ? ` (${s.env})` : ''} is not a read (${m[1].toUpperCase()}): a comparison only reads.`);
    const r = s.env ? await CSDBUtils.executeQueryIn(s.alias, sql, s.env) : await CSDBUtils.executeQuery(s.alias, sql);
    return (r.rows ?? []) as Array<Record<string, unknown>>;
};
const where = (s: Side) => `${s.query} on ${s.alias}${s.env ? ` in ${s.env}` : ''}`;
const tableRows = (dataTable: any): string[][] => (dataTable && typeof dataTable.raw === 'function' ? dataTable.raw() : Array.isArray(dataTable) ? dataTable : []);

export class CSDataCompareSteps {
    private async compare(src: Side, tgt: Side, o: CompareOptions): Promise<void> {
        CSReporter.info(`Comparing ${where(src)} with ${where(tgt)}${o.keys?.length ? ` by ${o.keys.join(', ')}` : ' (rows in order)'}`);
        const [source, target] = await Promise.all([rowsOf(src), rowsOf(tgt)]);
        const r = compareRows(source, target, projectRules(o));
        const text = describeComparison(r);
        if (!r.passed) throw new Error(`The data differs.\n${text}`);
        CSReporter.pass(text);
    }

    private async vitals(src: Side, tgt: Side, o: CompareOptions & { checks?: VitalCheck[] }): Promise<void> {
        CSReporter.info(`Vital checks of ${where(src)} and ${where(tgt)}`);
        const [source, target] = await Promise.all([rowsOf(src), rowsOf(tgt)]);
        const r = compareVitals(source, target, projectRules(o));
        const lines = r.differences.slice(0, 20).map((d) => `${d.column ? `${d.column}: ` : ''}${d.check} is ${showValue(d.source)} in the source, ${showValue(d.target)} in the target`);
        if (!r.passed) throw new Error(`The vital checks differ (source ${r.source.count} rows, target ${r.target.count}).\n${lines.join('\n')}${r.differences.length > 20 ? '\n…' : ''}`);
        const checks = o.checks ?? VITAL_CHECKS;
        const perColumn = checks.filter((c) => c !== 'count');
        CSReporter.pass(`The vital checks match (${checks.join(', ')}): ${r.source.count} rows${perColumn.length ? `, ${Object.keys(r.source.columns).length} columns` : ''}.`);
    }

    private static keys(k: string) { return k.split(',').map((x) => x.trim()).filter(Boolean); }

    // The run's environment for both
    @CSBDDStepDef('the database query {string} on {string} should match the query {string} on {string} by {string}')
    async queriesMatchByKey(sq: string, sa: string, tq: string, ta: string, keys: string): Promise<void> {
        await this.compare({ query: sq, alias: sa }, { query: tq, alias: ta }, { keys: CSDataCompareSteps.keys(keys) });
    }

    @CSBDDStepDef('the database query {string} on {string} should match the query {string} on {string} with:')
    async queriesMatchWith(sq: string, sa: string, tq: string, ta: string, dataTable: any): Promise<void> {
        await this.compare({ query: sq, alias: sa }, { query: tq, alias: ta }, compareOptionsFrom(tableRows(dataTable)));
    }

    // An environment for each side (the same table in qa and uat)
    @CSBDDStepDef('the database query {string} on {string} in {string} should match the query {string} on {string} in {string} by {string}')
    async queriesInEnvsMatchByKey(sq: string, sa: string, se: string, tq: string, ta: string, te: string, keys: string): Promise<void> {
        await this.compare({ query: sq, alias: sa, env: se }, { query: tq, alias: ta, env: te }, { keys: CSDataCompareSteps.keys(keys) });
    }

    @CSBDDStepDef('the database query {string} on {string} in {string} should match the query {string} on {string} in {string} with:')
    async queriesInEnvsMatchWith(sq: string, sa: string, se: string, tq: string, ta: string, te: string, dataTable: any): Promise<void> {
        await this.compare({ query: sq, alias: sa, env: se }, { query: tq, alias: ta, env: te }, compareOptionsFrom(tableRows(dataTable)));
    }

    /**
     * Tables of a database in two environments (or two connections), each table's rows by its keys:
     *   Then the database tables on "ORDERS_DB" in "qa" should match "ORDERS_DB" in "uat":
     *     | table     | keys              |
     *     | orders    | order_id          |
     *     | customers | customer_id       |
     *     | audit_log |                   |   (no keys: compared as a set of whole rows)
     * Ids generated in each environment differ for the same row: match by a business key and leave the ids out:
     *     | table     | keys         | ignore                |
     *     | orders    | order_number | order_id, customer_id |
     * Every table is compared; the step fails with a line per table that differs.
     */
    @CSBDDStepDef('the database tables on {string} in {string} should match {string} in {string}:')
    async tablesMatch(sa: string, se: string, ta: string, te: string, dataTable: any): Promise<void> {
        const rows = tableRows(dataTable).map((r) => r.map((x) => String(x ?? '').trim())).filter((r) => r[0] && r[0].toLowerCase() !== 'table');
        if (!rows.length) throw new Error('Name the tables to compare (| table | keys |).');
        const lines: string[] = [];
        let failed = 0;
        for (const [table, keyList = '', ignoreList = ''] of rows) {
            if (!/^[A-Za-z_][\w$#]*(\.[A-Za-z_][\w$#]*)?$/.test(table)) throw new Error(`"${table}" is not a table name (schema.table).`);
            const sql = `SELECT * FROM ${table}`;
            try {
                const [source, target] = await Promise.all([rowsOf({ query: sql, alias: sa, env: se }), rowsOf({ query: sql, alias: ta, env: te })]);
                const keys = CSDataCompareSteps.keys(keyList);
                // Columns left out: ids generated in each environment (order_id, customer_id) differ for the same row.
                const o = projectRules({ ignore: CSDataCompareSteps.keys(ignoreList), table });
                const out = ignoreRule(o.ignore, table);
                // No keys: every column (but the ones left out) is the key (rows compared as a set).
                const cols = keys.length ? keys : Object.keys(source[0] ?? target[0] ?? {}).filter((c) => !out(c));
                const r = compareRows(source, target, { ...o, keys: cols });
                if (r.passed) lines.push(`${table}: ${r.matched} rows match`);
                else { failed++; lines.push(`${table}: ${describeComparison(r, 5).split('\n').join('\n    ')}`); }
            } catch (e) { failed++; lines.push(`${table}: ${(e as Error).message}`); }
        }
        const text = lines.join('\n');
        if (failed) throw new Error(`${failed} of ${rows.length} tables differ between ${sa} in ${se} and ${ta} in ${te}.\n${text}`);
        CSReporter.pass(`${rows.length} table${rows.length === 1 ? '' : 's'} match${rows.length === 1 ? 'es' : ''} between ${sa} in ${se} and ${ta} in ${te}.\n${text}`);
    }

    @CSBDDStepDef('the database vital checks of {string} on {string} should match {string} on {string}')
    async vitalsMatch(sq: string, sa: string, tq: string, ta: string): Promise<void> {
        await this.vitals({ query: sq, alias: sa }, { query: tq, alias: ta }, {});
    }

    @CSBDDStepDef('the database vital checks of {string} on {string} should match {string} on {string} with:')
    async vitalsMatchWith(sq: string, sa: string, tq: string, ta: string, dataTable: any): Promise<void> {
        await this.vitals({ query: sq, alias: sa }, { query: tq, alias: ta }, compareOptionsFrom(tableRows(dataTable)));
    }

    @CSBDDStepDef('the database vital checks of {string} on {string} in {string} should match {string} on {string} in {string}')
    async vitalsInEnvsMatch(sq: string, sa: string, se: string, tq: string, ta: string, te: string): Promise<void> {
        await this.vitals({ query: sq, alias: sa, env: se }, { query: tq, alias: ta, env: te }, {});
    }

    @CSBDDStepDef('the database vital checks of {string} on {string} in {string} should match {string} on {string} in {string} with:')
    async vitalsInEnvsMatchWith(sq: string, sa: string, se: string, tq: string, ta: string, te: string, dataTable: any): Promise<void> {
        await this.vitals({ query: sq, alias: sa, env: se }, { query: tq, alias: ta, env: te }, compareOptionsFrom(tableRows(dataTable)));
    }
}
