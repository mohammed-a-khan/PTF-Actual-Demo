#!/usr/bin/env node
/**
 * Build script for CS Test Studio (studio/)
 *
 * Builds the Studio server (TypeScript) and its web UI into studio/dist, which ships inside the
 * framework package (see "files" and the "cs-test-studio" bin in the root package.json).
 *
 * The Studio's runtime packages (fastify, @fastify/static, typescript, dotenv, https-proxy-agent)
 * are dependencies of the framework itself, so an installed framework can start the Studio without
 * installing anything at first launch. studio/package.json only lists what is needed to build and
 * test it (UI libraries, Vite, type definitions).
 *
 * Like build-perf-app.js, the root .npmrc is copied into studio/ for the install (so a pipeline's
 * feed authentication works there too) and removed again afterwards, so it is never shipped.
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const studioDir = path.join(rootDir, 'studio');
const rootNpmrc = path.join(rootDir, '.npmrc');
const studioNpmrc = path.join(studioDir, '.npmrc');

if (!fs.existsSync(path.join(studioDir, 'package.json'))) {
    console.error('studio/package.json not found');
    process.exit(1);
}

let copiedNpmrc = false;
if (fs.existsSync(rootNpmrc) && !fs.existsSync(studioNpmrc)) {
    fs.copyFileSync(rootNpmrc, studioNpmrc);
    copiedNpmrc = true;
    console.log('Copied .npmrc to studio/ for the install');
}

try {
    console.log('\n--- Installing Studio build dependencies ---');
    // npm ci when the lockfile is there (same versions every time), npm install otherwise.
    run(fs.existsSync(path.join(studioDir, 'package-lock.json')) ? 'npm ci' : 'npm install', studioDir);

    console.log('\n--- Building Studio server and UI ---');
    run('npm run build', studioDir);

    for (const f of ['dist/src/cli.js', 'dist/ui/index.html']) {
        if (!fs.existsSync(path.join(studioDir, f))) throw new Error(`Studio build output missing: studio/${f}`);
    }
    console.log('\n✅ CS Test Studio built successfully (studio/dist)');
} catch (error) {
    console.error(`\n${error.message}`);
    process.exitCode = 1;
} finally {
    // Always runs (also after a failed step): the copied .npmrc holds feed credentials.
    if (copiedNpmrc) {
        try { fs.unlinkSync(studioNpmrc); console.log('Removed the copied studio/.npmrc'); } catch { /* already gone */ }
    }
}

function run(cmd, cwd) {
    console.log(`  > ${cmd} (in ${path.relative(rootDir, cwd)})`);
    try {
        execSync(cmd, { cwd, stdio: 'inherit' });
    } catch {
        throw new Error(`Failed: ${cmd} in ${path.relative(rootDir, cwd)}`);
    }
}
