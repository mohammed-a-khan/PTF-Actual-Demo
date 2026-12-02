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
    assert.equal(selectSql('oracle', 'APPDATA', 'IDX_PRODUCT', 10), 'SELECT * FROM "APPDATA"."IDX_PRODUCT" FETCH FIRST 10 ROWS ONLY');
});
