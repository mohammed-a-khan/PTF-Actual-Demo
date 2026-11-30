/**
 * API mocks in a test: start a mock from its definition (<name>.mock.json, see CSApiMock), send the application or the
 * API steps to it, check what it received. A mock runs on this computer while the scenario runs (stopped after it).
 *
 *   Given user is working with "Shop" API
 *   And the API mock "shop" is running
 *   And the API base URL is "{{mockUrl}}"
 *   When I send a GET request to "/api/v1/orders/1"
 *   Then the response status should be 200
 *   And the API mock "shop" should have received 1 request to "GET /api/v1/orders/1"
 *
 * "shop" is test/<project>/mocks/shop.mock.json (or a path to a .mock.json from the project's root). Its URL is
 * {{mockUrl}} (the last mock started) and {{mock.shop}}.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CSBDDStepDef } from '../../bdd/CSStepRegistry';
import { CSAfter } from '../../bdd/CSBDDDecorators';
import { CSApiContextManager } from '../../api/context/CSApiContextManager';
import { CSConfigurationManager } from '../../core/CSConfigurationManager';
import { CSReporter } from '../../reporter/CSReporter';
import { MockDefinition, RunningMock, startMock } from '../../api/mock/CSApiMock';

const running = new Map<string, RunningMock>();

function definitionFile(name: string): string {
    const root = process.cwd();
    if (/\.json$/i.test(name)) return path.resolve(root, name);
    const project = CSConfigurationManager.getInstance().get('PROJECT', 'common');
    return path.join(root, 'test', project, 'mocks', `${name}.mock.json`);
}

export class CSApiMockSteps {
    private async start(name: string, port?: number): Promise<void> {
        const file = definitionFile(name);
        if (!fs.existsSync(file)) throw new Error(`No mock definition ${path.relative(process.cwd(), file)}.`);
        let def: MockDefinition;
        try { def = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${path.relative(process.cwd(), file)} is not valid JSON: ${(e as Error).message}`); }
        const had = running.get(name);
        if (had) await had.close();
        const m = await startMock({ ...def, ...(port !== undefined ? { port } : {}) });
        running.set(name, m);
        const ctx = CSApiContextManager.getInstance().getCurrentContext();
        if (ctx) { ctx.setVariable('mockUrl', m.url); ctx.setVariable(`mock.${name}`, m.url); }
        CSReporter.pass(`The API mock "${def.name || name}" is running at ${m.url} (${def.routes.filter((r) => r.enabled !== false).length} routes)`);
    }

    @CSBDDStepDef('the API mock {string} is running')
    async mockRunning(name: string): Promise<void> { await this.start(name); }

    @CSBDDStepDef('the API mock {string} is running on port {int}')
    async mockRunningOn(name: string, port: number): Promise<void> { await this.start(name, port); }

    @CSBDDStepDef('the API mock {string} should have received {int} request to {string}')
    async mockReceivedOne(name: string, count: number, target: string): Promise<void> { await this.mockReceived(name, count, target); }

    @CSBDDStepDef('the API mock {string} should have received {int} requests to {string}')
    async mockReceived(name: string, count: number, target: string): Promise<void> {
        const m = running.get(name);
        if (!m) throw new Error(`The API mock "${name}" is not running.`);
        // "GET /orders/1" (method and path) or "/orders/1" (any method); the path without its query.
        const t = target.trim();
        const mm = /^([A-Za-z]+)\s+(\S+)$/.exec(t);
        const hits = m.log.filter((e) => (!mm || e.method === mm[1].toUpperCase()) && e.path.split('?')[0] === (mm ? mm[2] : t));
        if (hits.length !== count) throw new Error(`The API mock "${name}" received ${hits.length} request${hits.length === 1 ? '' : 's'} to ${t}, not ${count}. It received: ${m.log.slice(-10).map((e) => `${e.method} ${e.path} → ${e.status || 'dropped'}`).join('; ') || 'nothing'}.`);
        CSReporter.pass(`The API mock "${name}" received ${count} request${count === 1 ? '' : 's'} to ${t}`);
    }

    @CSBDDStepDef('the API mock {string} is stopped')
    async mockStopped(name: string): Promise<void> {
        const m = running.get(name);
        if (m) { await m.close(); running.delete(name); }
    }

    @CSAfter()
    async stopMocks(): Promise<void> {
        for (const [n, m] of [...running]) { await m.close().catch(() => undefined); running.delete(n); }
    }
}
