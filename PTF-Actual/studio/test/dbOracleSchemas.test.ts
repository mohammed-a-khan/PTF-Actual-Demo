import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { listConnections } from '../src/db/connections';
import { columnsSql, objectsSql, selectSql } from '../src/db/schema';

test('named queries (DB_QUERY_<NAME>, even one ending in _TYPE) are not connections', () => {
    const c = listConnections({
        DB_SHOP_ORACLE_TYPE: 'oracle', DB_SHOP_ORACLE_HOST: 'h', DB_SHOP_ORACLE_DATABASE: 'd', DB_SHOP_ORACLE_USERNAME: 'u', DB_SHOP_ORACLE_PASSWORD: 'p',
        DB_QUERY_GET_FIRST_IDX_PRODUCT_TYPE: 'select product_code from app.idx_product where rownum = 1',
        DB_QUERY_TYPE: 'select 1 from dual',
        DATABASE_CONNECTIONS: 'SHOP_ORACLE,select x from y,QUERY_A',
    });
    assert.deepEqual(c.map((x) => x.alias), ['SHOP_ORACLE']);
});

test('Oracle: objects of every schema the login can see (an application schema it was granted), not only its own', () => {
    const sql = objectsSql('oracle')!;
    assert.match(sql, /FROM all_objects/);
    assert.doesNotMatch(sql, /user_objects/);
    assert.match(sql, /owner NOT IN \('SYS', 'SYSTEM'/);
    const [cols, params] = columnsSql('oracle', 'APPDATA', 'IDX_PRODUCT')!;
    assert.match(cols, /FROM all_tab_columns t WHERE t\.owner = NVL\(\?, USER\)/);
    assert.deepEqual(params, ['APPDATA', 'IDX_PRODUCT']);
    assert.equal(selectSql('oracle', 'APPDATA', 'IDX_PRODUCT', 10), 'SELECT * FROM APPDATA.IDX_PRODUCT FETCH FIRST 10 ROWS ONLY');
});

test('table names are quoted only when the database needs it (as people write SQL)', () => {
    const { sqlName } = require('../src/db/schema') as typeof import('../src/db/schema');
    assert.equal(selectSql('oracle', 'SHOPAPP', 'ORDER_LINES', 100), 'SELECT * FROM SHOPAPP.ORDER_LINES FETCH FIRST 100 ROWS ONLY');
    assert.equal(sqlName('oracle', 'Order_Lines'), '"Order_Lines"', 'mixed case in Oracle must stay quoted');
    assert.equal(sqlName('oracle', 'ORDER'), '"ORDER"', 'a reserved word');
    assert.equal(sqlName('oracle', 'MY TABLE'), '"MY TABLE"');
    assert.equal(sqlName('oracle', 'TAB$HIST#1'), 'TAB$HIST#1');
    assert.equal(sqlName('oracle', '1ABC'), '"1ABC"');
    assert.equal(sqlName('postgresql', 'orders'), 'orders');
    assert.equal(sqlName('postgresql', 'Orders'), '"Orders"', 'PostgreSQL folds unquoted names to lower case');
    assert.equal(sqlName('sqlserver', 'Order Lines'), '[Order Lines]');
    assert.equal(sqlName('sqlserver', 'user'), '[user]');
    assert.equal(sqlName('mysql', 'order'), '`order`');
});

test('column types: node-oracledb 6 type names are shown, "unknown" never is', () => {
    const { columnsOf } = require('../src/db/cells') as typeof import('../src/db/cells');
    const c = columnsOf({
        fields: [
            { name: 'ORDER_ID', dataType: 'unknown', dbTypeName: 'NUMBER', dbType: { name: 'DB_TYPE_NUMBER', columnTypeName: 'NUMBER' } },
            { name: 'CREATED_AT', dataType: 'unknown', dbType: { name: 'DB_TYPE_DATE' } },
            { name: 'NOTE', dataType: 'unknown' },
        ],
        rows: [{ ORDER_ID: 1, CREATED_AT: new Date(), NOTE: 'x' }],
    });
    assert.deepEqual(c.map((x) => x.type), ['number', 'date', 'string']);
});

test('Oracle statements: the trailing ";" SQL tools strip is removed, several statements run in turn, PL/SQL blocks stay whole; a typo in the first word is pointed out', () => {
    const { splitOracle, keywordHint } = require('../src/db/safety') as typeof import('../src/db/safety');
    assert.deepEqual(splitOracle('select * from shopapp.orders;'), ['select * from shopapp.orders']);
    assert.deepEqual(splitOracle("select 1 from dual;\nselect 'a;b' from dual; -- done; really\n"), ['select 1 from dual', "select 'a;b' from dual"], 'a ";" in a string or comment does not split; a comment alone is not a statement');
    assert.deepEqual(splitOracle('BEGIN\n  update t set a = 1;\nEND;\n/\nselect 1 from dual;'), ['BEGIN\n  update t set a = 1;\nEND;', 'select 1 from dual']);
    assert.deepEqual(splitOracle('create or replace procedure p as begin null; end;'), ['create or replace procedure p as begin null; end;']);
    assert.equal(keywordHint('sdelect * from shopapp.orders;'), 'The statement starts with "sdelect": did you mean SELECT?');
    assert.equal(keywordHint('slect 1 from dual'), 'The statement starts with "slect": did you mean SELECT?');
    assert.equal(keywordHint('select 1 from dual'), null);
    assert.equal(keywordHint('foo bar'), null);
});
