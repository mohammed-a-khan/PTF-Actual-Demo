/** A 403 that names the network the request came from (a gateway taking only private-network calls) is explained, with the route used. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { networkRouteNote } from '../src/api/send';

const denied = JSON.stringify({ statusCode: 403, message: "Request originated from client public IP address 203.0.113.7, public network access on this 'Microsoft.ApiManagement/service/apim-example' is disabled." });

test('a gateway refusing a public-network caller gets a note naming the route the Studio took', () => {
    const direct = networkRouteNote(403, denied, null)!;
    assert.match(direct, /directly, without a proxy/);
    assert.match(direct, /Settings → Network/);
    assert.match(networkRouteNote(403, denied, 'http://proxy.example.com:8080')!, /through the proxy http:\/\/proxy\.example\.com:8080/);
    assert.ok(networkRouteNote(403, '{"error":"Client IP address 198.51.100.4 is not allowed"}', null));
});

test('other responses get no note', () => {
    assert.equal(networkRouteNote(200, denied, null), null);
    assert.equal(networkRouteNote(403, '{"error":"insufficient scope"}', null), null);
    assert.equal(networkRouteNote(401, denied, null), null);
});
