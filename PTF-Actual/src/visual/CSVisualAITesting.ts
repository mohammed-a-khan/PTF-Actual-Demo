import { Page, Locator } from '@playwright/test';
import { CSReporter } from '../reporter/CSReporter';
import { CSConfigurationManager } from '../core/CSConfigurationManager';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as zlib from 'zlib';
import {
    SmartVisualResult,
    SmartVisualOptions,
    PerceptualHashOptions,
    DctPerceptualHashOptions,
    SSIMOptions,
    StructuralComparisonOptions,
    LayoutChange,
    LayoutElementInfo,
    StructuralBaseline,
    PerceptualBaseline
} from './CSVisualAITypes';
import { computeSSIM } from './CSVisualSSIM';
import { computeDctPerceptualHash, dctPerceptualHashDistance } from './CSVisualDctPHash';
import { CSVisualBaselineStore } from './CSVisualBaselineStore';
import { decodePng, diffImages, encodePng } from './CSPngImage';
import { currentScenario, recordRunResult } from '../reporter/CSRunRecords';

/**
 * CSVisualAITesting - Enhanced Visual Comparison with AI Strategies
 *
 * Enhancement #11: Goes beyond pixel-level diff to provide perceptual hash
 * comparison, structural (layout-aware) comparison, and combined smart verdicts.
 *
 * This class complements the existing CSVisualTesting (pixel comparison) by adding:
 * - Perceptual hash comparison (catches human-visible changes, ignores sub-pixel diffs)
 * - Structural comparison (DOM/aria tree + bounding box layout analysis)
 * - Smart combined verdict (pixel + perceptual + structural)
 * - Region-based comparison
 *
 * Singleton pattern consistent with the framework.
 */
/** A screenshot compared with its baseline picture. */
interface PixelComparison {
    passed: boolean; diffPercentage: number; changedPixels?: number; totalPixels?: number;
    changedArea?: { x: number; y: number; width: number; height: number } | null; sizeChanged?: boolean;
    baselineCreated?: boolean; diffFile?: string;
    /** The same picture (byte for byte), not only within the pixel threshold. */
    exact?: boolean;
}

export class CSVisualAITesting {
    private static instance: CSVisualAITesting;
    private config: CSConfigurationManager;
    private enabled: boolean;
    private baseDir!: string;
    private baselineDir!: string;
    private actualDir!: string;
    private diffDir!: string;
    private perceptualThreshold: number;
    private layoutTolerance: number;
    /** B2: max Hamming distance for the DCT-pHash to pass. */
    private dctThreshold: number;
    /** B2: minimum mean-SSIM score for the SSIM comparison to pass. */
    private ssimThreshold: number;

    private constructor() {
        this.config = CSConfigurationManager.getInstance();
        this.enabled = this.config.getBoolean('VISUAL_AI_ENABLED', true);
        this.perceptualThreshold = this.config.getNumber('VISUAL_AI_PERCEPTUAL_THRESHOLD', 5);
        this.layoutTolerance = this.config.getNumber('VISUAL_AI_LAYOUT_TOLERANCE', 10);
        // B2 defaults — DCT-pHash is more sensitive than the average-hash variant,
        // so a slightly higher tolerance still rejects real changes; SSIM ≥ 0.99 is
        // the practical "no human-perceivable change" boundary.
        this.dctThreshold = this.config.getNumber('VISUAL_AI_DCT_THRESHOLD', 8);
        this.ssimThreshold = this.config.getNumber('VISUAL_AI_SSIM_THRESHOLD', 0.99);
        this.initializeDirectories();
    }

    public static getInstance(): CSVisualAITesting {
        if (!CSVisualAITesting.instance) {
            CSVisualAITesting.instance = new CSVisualAITesting();
        }
        return CSVisualAITesting.instance;
    }

    private initializeDirectories(): void {
        const configDir = this.config.get('VISUAL_AI_DIR', 'test/visual-ai');
        this.baseDir = path.join(process.cwd(), configDir);
        this.baselineDir = path.join(this.baseDir, 'baseline');
        this.actualDir = path.join(this.baseDir, 'actual');
        this.diffDir = path.join(this.baseDir, 'diff');

        [this.baselineDir, this.actualDir, this.diffDir].forEach(dir => {
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
        });
    }

    // =========================================================================
    // 1. PERCEPTUAL HASH COMPARISON
    // =========================================================================

    /**
     * Compares a page screenshot against baseline using perceptual hashing.
     * Perceptual hashing downscales the image to a small grid, converts to
     * grayscale, and generates a binary hash based on average pixel values.
     * This ignores sub-pixel rendering differences while catching visually
     * meaningful changes.
     *
     * @param page - Playwright Page instance
     * @param snapshotName - Name for the snapshot baseline
     * @param options - Perceptual hash options (hashSize, threshold)
     * @returns Object with passed status, hammingDistance, and maxDistance
     */
    public async comparePerceptual(
        page: Page,
        snapshotName: string,
        options?: PerceptualHashOptions & { fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number } }
    ): Promise<{ passed: boolean; hammingDistance: number; maxDistance: number; message: string }> {
        if (!this.enabled) {
            return { passed: true, hammingDistance: 0, maxDistance: 0, message: 'Visual AI testing is disabled' };
        }

        CSReporter.startStep(`Perceptual hash comparison: ${snapshotName}`);

        try {
            const hashSize = options?.hashSize || 8;
            const threshold = options?.threshold ?? this.perceptualThreshold;
            const maxDistance = hashSize * hashSize;

            // Take screenshot and compute perceptual hash
            const screenshotBuffer = await page.screenshot({
                fullPage: options?.fullPage !== false,
                type: 'png',
                ...(options?.clip ? { clip: options.clip, fullPage: false } : {})
            });

            const currentHash = await this.computePerceptualHash(page, hashSize, options?.clip);

            // Save actual hash
            const actualHashPath = path.join(this.actualDir, `${snapshotName}.phash`);
            const actualData: PerceptualBaseline = {
                hash: currentHash,
                hashSize,
                timestamp: new Date().toISOString()
            };
            fs.writeFileSync(actualHashPath, JSON.stringify(actualData, null, 2));

            // Check baseline
            const baselineHashPath = path.join(this.baselineDir, `${snapshotName}.phash`);
            if (!fs.existsSync(baselineHashPath)) {
                // Create baseline
                fs.writeFileSync(baselineHashPath, JSON.stringify(actualData, null, 2));
                CSReporter.warn(`Perceptual baseline created for: ${snapshotName}`);
                CSReporter.endStep('pass');
                return { passed: true, hammingDistance: 0, maxDistance, message: 'Baseline created' };
            }

            // Load baseline and compare
            const baselineData: PerceptualBaseline = JSON.parse(fs.readFileSync(baselineHashPath, 'utf-8'));
            const hammingDistance = this.hammingDistance(baselineData.hash, currentHash);
            const passed = hammingDistance <= threshold;

            const message = passed
                ? `Perceptual match passed (distance: ${hammingDistance}/${maxDistance}, threshold: ${threshold})`
                : `Perceptual match failed (distance: ${hammingDistance}/${maxDistance}, threshold: ${threshold})`;

            if (passed) {
                CSReporter.pass(message);
                CSReporter.endStep('pass');
            } else {
                CSReporter.fail(message);
                CSReporter.endStep('fail');
            }

            return { passed, hammingDistance, maxDistance, message };
        } catch (error: any) {
            CSReporter.fail(`Perceptual comparison error: ${error.message}`);
            CSReporter.endStep('fail');
            throw error;
        }
    }

    /**
     * Compute a perceptual hash of the current page by downscaling to an NxN
     * grayscale grid and hashing based on average pixel brightness.
     *
     * Uses page.evaluate() to render the screenshot into a canvas element in
     * the browser, downsample, and extract grayscale pixel values. This avoids
     * any external image processing dependency.
     */
    private async computePerceptualHash(
        page: Page,
        hashSize: number,
        clip?: { x: number; y: number; width: number; height: number }
    ): Promise<string> {
        // Take screenshot as base64, then process in browser via canvas
        const screenshotBuffer = await page.screenshot({
            fullPage: !clip,
            type: 'png',
            ...(clip ? { clip, fullPage: false } : {})
        });
        const base64 = screenshotBuffer.toString('base64');

        const grayscalePixels: number[] = await page.evaluate(
            async ({ imgBase64, size }) => {
                return new Promise<number[]>((resolve, reject) => {
                    const img = new Image();
                    img.onload = () => {
                        const canvas = document.createElement('canvas');
                        canvas.width = size;
                        canvas.height = size;
                        const ctx = canvas.getContext('2d');
                        if (!ctx) {
                            reject(new Error('Failed to get canvas 2d context'));
                            return;
                        }
                        // Draw the screenshot downscaled to hashSize x hashSize
                        ctx.drawImage(img, 0, 0, size, size);
                        const imageData = ctx.getImageData(0, 0, size, size);
                        const pixels: number[] = [];
                        for (let i = 0; i < imageData.data.length; i += 4) {
                            const r = imageData.data[i];
                            const g = imageData.data[i + 1];
                            const b = imageData.data[i + 2];
                            // Standard luminance formula
                            pixels.push(Math.round(0.299 * r + 0.587 * g + 0.114 * b));
                        }
                        resolve(pixels);
                    };
                    img.onerror = () => reject(new Error('Failed to load screenshot image'));
                    img.src = `data:image/png;base64,${imgBase64}`;
                });
            },
            { imgBase64: base64, size: hashSize }
        );

        // Compute average
        const avg = grayscalePixels.reduce((sum, v) => sum + v, 0) / grayscalePixels.length;

        // Generate binary hash: 1 if above average, 0 if below
        const hashBits = grayscalePixels.map(p => (p >= avg ? '1' : '0'));
        return hashBits.join('');
    }

    /**
     * Calculate Hamming distance between two binary hash strings.
     */
    private hammingDistance(hash1: string, hash2: string): number {
        const len = Math.max(hash1.length, hash2.length);
        let distance = 0;
        for (let i = 0; i < len; i++) {
            if ((hash1[i] || '0') !== (hash2[i] || '0')) {
                distance++;
            }
        }
        return distance;
    }

    // =========================================================================
    // B2: DCT-based perceptual hash comparison
    // =========================================================================

    /**
     * Compare a page screenshot against baseline using a DCT-based
     * perceptual hash. More robust than the average-hash variant
     * (`comparePerceptual`) — captures low-frequency structural
     * content, so small rotations/crops and brightness/contrast
     * shifts don't flip the hash.
     *
     * Stores the hash as `${snapshotName}.dct-phash` (separate from
     * the existing `.phash` aHash baseline so both can coexist).
     */
    public async comparePerceptualDct(
        page: Page,
        snapshotName: string,
        options?: DctPerceptualHashOptions & { fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number } }
    ): Promise<{ passed: boolean; hammingDistance: number; maxDistance: number; threshold: number; adaptive: boolean; message: string }> {
        if (!this.enabled) {
            return { passed: true, hammingDistance: 0, maxDistance: 64, threshold: 0, adaptive: false, message: 'Visual AI testing is disabled' };
        }

        CSReporter.startStep(`DCT-pHash comparison: ${snapshotName}`);

        try {
            const screenshotBuffer = await page.screenshot({
                fullPage: options?.fullPage !== false,
                type: 'png',
                ...(options?.clip ? { clip: options.clip, fullPage: false } : {})
            });

            const currentHash = await computeDctPerceptualHash(screenshotBuffer);
            if (!currentHash) {
                CSReporter.fail('DCT-pHash compute failed');
                CSReporter.endStep('fail');
                return { passed: false, hammingDistance: 64, maxDistance: 64, threshold: 0, adaptive: false, message: 'Failed to compute DCT-pHash' };
            }

            const actualHashPath = path.join(this.actualDir, `${snapshotName}.dct-phash`);
            fs.writeFileSync(actualHashPath, JSON.stringify({ hash: currentHash, timestamp: new Date().toISOString() }, null, 2));

            const baselineHashPath = path.join(this.baselineDir, `${snapshotName}.dct-phash`);
            if (!fs.existsSync(baselineHashPath)) {
                fs.writeFileSync(baselineHashPath, JSON.stringify({ hash: currentHash, timestamp: new Date().toISOString() }, null, 2));
                CSReporter.warn(`DCT-pHash baseline created for: ${snapshotName}`);
                CSReporter.endStep('pass');
                return { passed: true, hammingDistance: 0, maxDistance: 64, threshold: 0, adaptive: false, message: 'Baseline created' };
            }

            const baselineData: { hash: string } = JSON.parse(fs.readFileSync(baselineHashPath, 'utf-8'));
            const hammingDistance = dctPerceptualHashDistance(baselineData.hash, currentHash);

            // Threshold resolution: adaptive (from baseline store) > options > config default.
            const staticThreshold = options?.threshold ?? this.dctThreshold;
            const adaptive = CSVisualBaselineStore.getInstance().getAdaptiveThreshold(snapshotName, 'phash-dct');
            const threshold = adaptive !== null ? Math.round(adaptive) : staticThreshold;
            const passed = hammingDistance >= 0 && hammingDistance <= threshold;

            // Feed stable scores back to the baseline store so future
            // runs converge on a learned tolerance.
            if (passed) {
                CSVisualBaselineStore.getInstance().recordStableScore(
                    snapshotName, 'phash-dct', 'lower-is-better', hammingDistance,
                );
            }

            const message = passed
                ? `DCT-pHash match passed (distance: ${hammingDistance}/64, threshold: ${threshold}${adaptive !== null ? ', adaptive' : ''})`
                : `DCT-pHash match failed (distance: ${hammingDistance}/64, threshold: ${threshold}${adaptive !== null ? ', adaptive' : ''})`;

            if (passed) {
                CSReporter.pass(message);
                CSReporter.endStep('pass');
            } else {
                CSReporter.fail(message);
                CSReporter.endStep('fail');
            }
            return { passed, hammingDistance, maxDistance: 64, threshold, adaptive: adaptive !== null, message };
        } catch (error: any) {
            CSReporter.fail(`DCT-pHash comparison error: ${error.message}`);
            CSReporter.endStep('fail');
            throw error;
        }
    }

    // =========================================================================
    // B2: SSIM comparison
    // =========================================================================

    /**
     * Compare a page screenshot against the existing pixel baseline
     * (the `${snapshotName}.png` written by `comparePixelHash`) via
     * Mean SSIM. SSIM correlates with human perception of image
     * quality — anti-aliasing noise scores near 1, real structural
     * change scores well below 0.95.
     */
    public async compareSSIM(
        page: Page,
        snapshotName: string,
        options?: SSIMOptions & { fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number } }
    ): Promise<{ passed: boolean; score: number; threshold: number; adaptive: boolean; message: string }> {
        if (!this.enabled) {
            return { passed: true, score: 1, threshold: 0, adaptive: false, message: 'Visual AI testing is disabled' };
        }

        CSReporter.startStep(`SSIM comparison: ${snapshotName}`);

        try {
            const currentBuffer = await page.screenshot({
                fullPage: options?.fullPage !== false,
                type: 'png',
                ...(options?.clip ? { clip: options.clip, fullPage: false } : {})
            });

            const baselinePngPath = path.join(this.baselineDir, `${snapshotName}.png`);
            if (!fs.existsSync(baselinePngPath)) {
                fs.writeFileSync(baselinePngPath, currentBuffer);
                CSReporter.warn(`SSIM baseline PNG created for: ${snapshotName}`);
                CSReporter.endStep('pass');
                return { passed: true, score: 1, threshold: 0, adaptive: false, message: 'Baseline created' };
            }

            const baselineBuffer = fs.readFileSync(baselinePngPath);
            const score = await computeSSIM(baselineBuffer, currentBuffer, {
                width: options?.width,
                height: options?.height,
            });

            if (score < 0) {
                CSReporter.fail('SSIM compute failed');
                CSReporter.endStep('fail');
                return { passed: false, score: 0, threshold: 0, adaptive: false, message: 'Failed to compute SSIM' };
            }

            // Threshold resolution: adaptive (from baseline store) > options > config default.
            const staticThreshold = options?.threshold ?? this.ssimThreshold;
            const adaptive = CSVisualBaselineStore.getInstance().getAdaptiveThreshold(snapshotName, 'ssim');
            const threshold = adaptive !== null ? adaptive : staticThreshold;
            const passed = score >= threshold;

            if (passed) {
                CSVisualBaselineStore.getInstance().recordStableScore(
                    snapshotName, 'ssim', 'higher-is-better', score,
                );
            }

            const message = passed
                ? `SSIM match passed (score: ${score.toFixed(4)}, threshold: ${threshold.toFixed(4)}${adaptive !== null ? ', adaptive' : ''})`
                : `SSIM match failed (score: ${score.toFixed(4)}, threshold: ${threshold.toFixed(4)}${adaptive !== null ? ', adaptive' : ''})`;

            if (passed) {
                CSReporter.pass(message);
                CSReporter.endStep('pass');
            } else {
                CSReporter.fail(message);
                CSReporter.endStep('fail');
            }
            return { passed, score, threshold, adaptive: adaptive !== null, message };
        } catch (error: any) {
            CSReporter.fail(`SSIM comparison error: ${error.message}`);
            CSReporter.endStep('fail');
            throw error;
        }
    }

    // =========================================================================
    // 2. STRUCTURAL COMPARISON (LAYOUT-AWARE)
    // =========================================================================

    /**
     * Compares DOM structure and layout positions against a baseline.
     * Uses aria snapshots for semantic comparison and bounding boxes for
     * layout change detection.
     *
     * @param page - Playwright Page instance
     * @param snapshotName - Name for the snapshot baseline
     * @param options - Structural comparison options
     * @returns Object with passed status, ariaChanges, and layoutChanges
     */
    public async compareStructural(
        page: Page,
        snapshotName: string,
        options?: StructuralComparisonOptions & { fullPage?: boolean }
    ): Promise<{ passed: boolean; ariaChanges: string[]; layoutChanges: LayoutChange[]; message: string; olderBaseline?: boolean }> {
        if (!this.enabled) {
            return { passed: true, ariaChanges: [], layoutChanges: [], message: 'Visual AI testing is disabled' };
        }

        CSReporter.startStep(`Structural comparison: ${snapshotName}`);

        try {
            const tolerance = options?.layoutTolerance ?? this.layoutTolerance;
            const ignoreRoles = options?.ignoreRoles || [];

            // Capture current aria snapshot (of the region only, for a region check)
            const currentAriaSnapshot = await page.locator(options?.scope ?? 'body').first().ariaSnapshot();

            // Capture current layout (bounding boxes of interactive elements)
            const currentLayout = await this.captureLayoutElements(page, ignoreRoles, options?.scope);

            // Save actual structural data
            const actualStructPath = path.join(this.actualDir, `${snapshotName}.structural.json`);
            const actualData: StructuralBaseline = {
                ariaSnapshot: currentAriaSnapshot,
                layoutElements: currentLayout,
                timestamp: new Date().toISOString(),
                ...(options?.scope ? { scope: options.scope } : {}),
            };
            fs.writeFileSync(actualStructPath, JSON.stringify(actualData, null, 2));

            // Save aria snapshot as YAML-like file for readability
            const actualAriaPath = path.join(this.actualDir, `${snapshotName}.aria.yaml`);
            fs.writeFileSync(actualAriaPath, currentAriaSnapshot);

            // Check baseline
            const baselineStructPath = path.join(this.baselineDir, `${snapshotName}.structural.json`);
            const baselineAriaPath = path.join(this.baselineDir, `${snapshotName}.aria.yaml`);

            if (!fs.existsSync(baselineStructPath)) {
                // Create baseline
                fs.writeFileSync(baselineStructPath, JSON.stringify(actualData, null, 2));
                fs.writeFileSync(baselineAriaPath, currentAriaSnapshot);
                CSReporter.warn(`Structural baseline created for: ${snapshotName}`);
                CSReporter.endStep('pass');
                return { passed: true, ariaChanges: [], layoutChanges: [], message: 'Baseline created' };
            }

            // Load baseline
            const baselineData: StructuralBaseline = JSON.parse(fs.readFileSync(baselineStructPath, 'utf-8'));
            // A baseline of another scope (a region's, saved before regions had their own structure: the whole
            // page's) cannot be compared: the caller decides (a region upgrades it when its picture is unchanged).
            if ((baselineData.scope ?? null) !== (options?.scope ?? null)) {
                CSReporter.info(`Structural baseline of '${snapshotName}' is of ${baselineData.scope ? `'${baselineData.scope}'` : 'the whole page'}: not compared`);
                CSReporter.endStep('pass');
                return { passed: true, ariaChanges: [], layoutChanges: [], message: 'Baseline of another scope', olderBaseline: true };
            }

            // Compare aria snapshots (line-by-line diff)
            const ariaChanges = this.compareAriaSnapshots(baselineData.ariaSnapshot, currentAriaSnapshot);

            // Compare layout positions
            const layoutChanges = options?.ignorePositionChanges
                ? []
                : this.compareLayouts(baselineData.layoutElements, currentLayout, tolerance);

            const passed = ariaChanges.length === 0 && layoutChanges.length === 0;

            const changeSummary: string[] = [];
            if (ariaChanges.length > 0) {
                changeSummary.push(`${ariaChanges.length} aria change(s)`);
            }
            if (layoutChanges.length > 0) {
                changeSummary.push(`${layoutChanges.length} layout change(s)`);
            }

            const message = passed
                ? `Structural comparison passed for: ${snapshotName}`
                : `Structural comparison failed for: ${snapshotName} — ${changeSummary.join(', ')}`;

            // Save diff report
            if (!passed) {
                const diffReport = {
                    snapshotName,
                    ariaChanges,
                    layoutChanges,
                    timestamp: new Date().toISOString()
                };
                const diffPath = path.join(this.diffDir, `${snapshotName}.structural-diff.json`);
                fs.writeFileSync(diffPath, JSON.stringify(diffReport, null, 2));
            }

            if (passed) {
                CSReporter.pass(message);
                CSReporter.endStep('pass');
            } else {
                CSReporter.fail(message);
                // Log individual changes
                for (const change of ariaChanges) {
                    CSReporter.info(`  Aria: ${change}`);
                }
                for (const change of layoutChanges) {
                    const desc = this.describeLayoutChange(change);
                    CSReporter.info(`  Layout: ${desc}`);
                }
                CSReporter.endStep('fail');
            }

            return { passed, ariaChanges, layoutChanges, message };
        } catch (error: any) {
            CSReporter.fail(`Structural comparison error: ${error.message}`);
            CSReporter.endStep('fail');
            throw error;
        }
    }

    /**
     * Capture bounding boxes and identifiers for interactive elements on the page.
     */
    private async captureLayoutElements(page: Page, ignoreRoles: string[], scope?: string): Promise<LayoutElementInfo[]> {
        // The region as Playwright finds it (the same selector as its picture: CSS into shadow roots, text=, xpath=…).
        // A region that is not there is an error, not the whole page.
        const region = scope ? await page.locator(scope).first().elementHandle({ timeout: 10000 }).catch(() => null) : null;
        if (scope && !region) throw new Error(`The region ${scope} is not on the page.`);
        const elements: LayoutElementInfo[] = await page.evaluate(({ rolesToIgnore, rootEl }) => {
            // A region: its elements only, positioned relative to it (the region moving on the page is not a
            // change inside it).
            const root: ParentNode = (rootEl as Element | null) || document;
            const origin = root instanceof Element ? root.getBoundingClientRect() : { x: 0, y: 0 };
            const interactiveSelectors = [
                'button', 'a', 'input', 'select', 'textarea',
                '[role="button"]', '[role="link"]', '[role="tab"]',
                '[role="menuitem"]', '[role="checkbox"]', '[role="radio"]',
                '[role="switch"]', '[role="slider"]', '[role="textbox"]',
                '[role="combobox"]', '[role="listbox"]', '[role="dialog"]',
                '[role="navigation"]', '[role="main"]', '[role="banner"]',
                '[role="contentinfo"]', 'h1', 'h2', 'h3', 'nav', 'header', 'footer'
            ];

            const results: Array<{
                selector: string;
                role: string;
                name: string;
                boundingBox: { x: number; y: number; width: number; height: number };
            }> = [];
            const seen = new Set<Element>();

            for (const sel of interactiveSelectors) {
                const els = root.querySelectorAll(sel);
                els.forEach(el => {
                    if (seen.has(el)) return;
                    seen.add(el);

                    const role = el.getAttribute('role') || el.tagName.toLowerCase();
                    if (rolesToIgnore.includes(role)) return;

                    const rect = el.getBoundingClientRect();
                    if (rect.width === 0 && rect.height === 0) return;

                    const name =
                        el.getAttribute('aria-label') ||
                        el.getAttribute('title') ||
                        (el as HTMLElement).innerText?.substring(0, 50)?.trim() ||
                        el.getAttribute('name') ||
                        '';

                    results.push({
                        selector: `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}`,
                        role,
                        name,
                        boundingBox: {
                            x: Math.round(rect.x - origin.x),
                            y: Math.round(rect.y - origin.y),
                            width: Math.round(rect.width),
                            height: Math.round(rect.height)
                        }
                    });
                });
            }

            return results;
        }, { rolesToIgnore: ignoreRoles, rootEl: region });
        await region?.dispose().catch(() => undefined);

        return elements;
    }

    /**
     * Compare two aria snapshot strings line by line.
     * Returns a list of human-readable change descriptions.
     */
    private compareAriaSnapshots(baseline: string, current: string): string[] {
        const baselineLines = baseline.split('\n').map(l => l.trim()).filter(l => l.length > 0);
        const currentLines = current.split('\n').map(l => l.trim()).filter(l => l.length > 0);
        const changes: string[] = [];

        const baselineSet = new Set(baselineLines);
        const currentSet = new Set(currentLines);

        // Lines removed from baseline
        for (const line of baselineLines) {
            if (!currentSet.has(line)) {
                changes.push(`Removed: "${line}"`);
            }
        }

        // Lines added in current
        for (const line of currentLines) {
            if (!baselineSet.has(line)) {
                changes.push(`Added: "${line}"`);
            }
        }

        return changes;
    }

    /**
     * Compare layout element positions between baseline and current captures.
     * Detects moved, resized, added, and removed elements.
     */
    private compareLayouts(
        baseline: LayoutElementInfo[],
        current: LayoutElementInfo[],
        tolerance: number
    ): LayoutChange[] {
        const changes: LayoutChange[] = [];

        // Build maps keyed by role+name for matching
        const baseMap = new Map<string, LayoutElementInfo>();
        for (const el of baseline) {
            const key = `${el.role}::${el.name}`;
            if (!baseMap.has(key)) {
                baseMap.set(key, el);
            }
        }

        const currMap = new Map<string, LayoutElementInfo>();
        for (const el of current) {
            const key = `${el.role}::${el.name}`;
            if (!currMap.has(key)) {
                currMap.set(key, el);
            }
        }

        // Check for moved/resized elements
        for (const [key, baseEl] of baseMap) {
            const currEl = currMap.get(key);
            if (!currEl) {
                changes.push({
                    element: `${baseEl.role} '${baseEl.name}'`,
                    type: 'removed',
                    before: baseEl.boundingBox
                });
                continue;
            }

            const bb = baseEl.boundingBox;
            const cb = currEl.boundingBox;

            const positionMoved =
                Math.abs(bb.x - cb.x) > tolerance ||
                Math.abs(bb.y - cb.y) > tolerance;

            const sizeChanged =
                Math.abs(bb.width - cb.width) > tolerance ||
                Math.abs(bb.height - cb.height) > tolerance;

            if (positionMoved && sizeChanged) {
                changes.push({
                    element: `${baseEl.role} '${baseEl.name}'`,
                    type: 'moved',
                    before: bb,
                    after: cb
                });
                changes.push({
                    element: `${baseEl.role} '${baseEl.name}'`,
                    type: 'resized',
                    before: bb,
                    after: cb
                });
            } else if (positionMoved) {
                changes.push({
                    element: `${baseEl.role} '${baseEl.name}'`,
                    type: 'moved',
                    before: bb,
                    after: cb
                });
            } else if (sizeChanged) {
                changes.push({
                    element: `${baseEl.role} '${baseEl.name}'`,
                    type: 'resized',
                    before: bb,
                    after: cb
                });
            }
        }

        // Check for added elements
        for (const [key, currEl] of currMap) {
            if (!baseMap.has(key)) {
                changes.push({
                    element: `${currEl.role} '${currEl.name}'`,
                    type: 'added',
                    after: currEl.boundingBox
                });
            }
        }

        return changes;
    }

    /**
     * Generate a human-readable description for a layout change.
     */
    private describeLayoutChange(change: LayoutChange): string {
        switch (change.type) {
            case 'moved':
                return `${change.element} moved from (${change.before!.x},${change.before!.y}) to (${change.after!.x},${change.after!.y})`;
            case 'resized':
                return `${change.element} resized from ${change.before!.width}x${change.before!.height} to ${change.after!.width}x${change.after!.height}`;
            case 'added':
                return `${change.element} added at (${change.after!.x},${change.after!.y})`;
            case 'removed':
                return `${change.element} removed (was at ${change.before!.x},${change.before!.y})`;
            default:
                return `${change.element}: ${change.type}`;
        }
    }

    // =========================================================================
    // 3. COMBINED SMART COMPARISON
    // =========================================================================

    /**
     * Runs all three comparison strategies (pixel hash, perceptual hash,
     * structural) and returns a combined verdict.
     *
     * Verdict logic:
     * - Pixel passes => 'identical'
     * - Pixel fails, perceptual passes => 'cosmetic_only' (sub-pixel rendering)
     * - Perceptual fails, structural passes => 'visual_change' (style change, structure intact)
     * - Structural fails => 'structural_change' (DOM/layout changed)
     */
    public async compareSmartVisual(
        page: Page,
        snapshotName: string,
        options?: SmartVisualOptions
    ): Promise<SmartVisualResult> {
        if (!this.enabled) {
            return {
                passed: true,
                verdict: 'identical',
                pixelResult: { passed: true, diffPercentage: 0 },
                perceptualResult: { passed: true, hammingDistance: 0, maxDistance: 64 },
                structuralResult: { passed: true, ariaChanges: [], layoutChanges: [] },
                message: 'Visual AI testing is disabled',
                recommendations: []
            };
        }

        CSReporter.startStep(`Smart visual comparison: ${snapshotName}`);

        try {
            // Update baselines if requested
            if (options?.updateBaseline) {
                await this.updateSmartBaseline(page, snapshotName, options);
                CSReporter.endStep('pass');
                return {
                    passed: true,
                    verdict: 'identical',
                    pixelResult: { passed: true, diffPercentage: 0 },
                    perceptualResult: { passed: true, hammingDistance: 0, maxDistance: 64 },
                    structuralResult: { passed: true, ariaChanges: [], layoutChanges: [] },
                    message: 'Baselines updated',
                    recommendations: []
                };
            }

            // Run pixel comparison (simple hash-based check like existing CSVisualTesting)
            const pixelResult = await this.comparePixelHash(page, snapshotName, options);

            // Run perceptual hash comparison
            const perceptualResult = await this.comparePerceptual(page, snapshotName, {
                hashSize: options?.perceptual?.hashSize,
                threshold: options?.perceptual?.threshold,
                fullPage: options?.fullPage
            });

            // B2: Optional DCT-pHash tier. Runs when caller passes `perceptualDct`
            // options OR when the global `VISUAL_AI_DCT_ENABLED` config is on.
            const dctEnabled = options?.perceptualDct !== undefined
                || this.config.getBoolean('VISUAL_AI_DCT_ENABLED', false);
            let perceptualDctResult: { passed: boolean; hammingDistance: number; maxDistance: number; threshold: number; adaptive: boolean } | undefined;
            if (dctEnabled) {
                const r = await this.comparePerceptualDct(page, snapshotName, {
                    threshold: options?.perceptualDct?.threshold,
                    fullPage: options?.fullPage,
                });
                perceptualDctResult = {
                    passed: r.passed,
                    hammingDistance: r.hammingDistance,
                    maxDistance: r.maxDistance,
                    threshold: r.threshold,
                    adaptive: r.adaptive,
                };
            }

            // B2: Optional SSIM tier. Same gating pattern.
            const ssimEnabled = options?.ssim !== undefined
                || this.config.getBoolean('VISUAL_AI_SSIM_ENABLED', false);
            let ssimResult: { passed: boolean; score: number; threshold: number; adaptive: boolean } | undefined;
            if (ssimEnabled) {
                const r = await this.compareSSIM(page, snapshotName, {
                    threshold: options?.ssim?.threshold,
                    width: options?.ssim?.width,
                    height: options?.ssim?.height,
                    fullPage: options?.fullPage,
                });
                ssimResult = { passed: r.passed, score: r.score, threshold: r.threshold, adaptive: r.adaptive };
            }

            // Run structural comparison
            const structuralResult = await this.compareStructural(page, snapshotName, {
                ignorePositionChanges: options?.structural?.ignorePositionChanges,
                layoutTolerance: options?.structural?.layoutTolerance,
                ignoreRoles: options?.structural?.ignoreRoles,
                fullPage: options?.fullPage
            });

            // Determine verdict. Tier order from fastest/strictest to slowest/most-tolerant:
            //   pixel-hash  -> aHash perceptual  -> DCT-pHash  -> SSIM  -> structural
            // The first tier that says "match" wins. If the cheaper tiers say "different"
            // but a more accurate tier (DCT-pHash or SSIM) confirms match within tolerance,
            // we still call it a pass with a "cosmetic_only" verdict.
            let verdict: SmartVisualResult['verdict'];
            let passed: boolean;
            let message: string;
            const recommendations: string[] = [];

            const perceptuallyClean = perceptualResult.passed
                || (perceptualDctResult ? perceptualDctResult.passed : false)
                || (ssimResult ? ssimResult.passed : false);

            const pixelNote = `${pixelResult.diffPercentage.toFixed(2)}% of pixels changed`;
            if (pixelResult.baselineCreated) {
                verdict = 'identical';
                passed = true;
                message = `No baseline for '${snapshotName}': this screenshot is now the baseline (review it)`;
            } else if (!structuralResult.passed) {
                // Elements added, removed or moved (or their roles/names changed): never cosmetic, however
                // similar the pictures' hashes are.
                verdict = 'structural_change';
                passed = false;
                message = `Page '${snapshotName}' has structural changes. ${structuralResult.ariaChanges.length} aria change(s), ${structuralResult.layoutChanges.length} layout change(s); ${pixelNote}`;
                recommendations.push('Page structure has changed — elements may have been added, removed, or repositioned.');
                if (structuralResult.ariaChanges.length > 0) {
                    recommendations.push(`Aria changes: ${structuralResult.ariaChanges.slice(0, 3).join('; ')}`);
                }
                if (structuralResult.layoutChanges.length > 0) {
                    const descs = structuralResult.layoutChanges.slice(0, 3).map(c => this.describeLayoutChange(c));
                    recommendations.push(`Layout changes: ${descs.join('; ')}`);
                }
            } else if (pixelResult.passed && pixelResult.exact) {
                // The same picture and the same structure (an accessible name or alt text that changed is a
                // structural change above, even when the picture is the same).
                verdict = 'identical';
                passed = true;
                message = `Page '${snapshotName}' is visually identical to baseline`;
            } else if (pixelResult.passed) {
                // Pixels differ only by rendering noise (under VISUAL_AI_PIXEL_THRESHOLD).
                verdict = 'cosmetic_only';
                passed = true;
                message = `Page '${snapshotName}' differs only by rendering noise (no pixel beyond VISUAL_AI_PIXEL_THRESHOLD, structure unchanged)`;
            } else if (perceptuallyClean) {
                verdict = 'cosmetic_only';
                passed = true;
                const tier = perceptualResult.passed ? 'aHash'
                    : (perceptualDctResult && perceptualDctResult.passed) ? 'DCT-pHash'
                    : 'SSIM';
                message = `Page '${snapshotName}' has cosmetic-only differences (${tier} within tolerance, structure unchanged); ${pixelNote}`;
                recommendations.push(`Cosmetic differences confirmed by ${tier} — likely sub-pixel rendering or anti-aliasing.`);
            } else {
                verdict = 'visual_change';
                passed = false;
                const dctNote = perceptualDctResult ? `, DCT-pHash distance: ${perceptualDctResult.hammingDistance}/${perceptualDctResult.maxDistance}` : '';
                const ssimNote = ssimResult ? `, SSIM: ${ssimResult.score.toFixed(4)}` : '';
                message = `Page '${snapshotName}' has visual changes but DOM structure is intact; ${pixelNote}. aHash distance: ${perceptualResult.hammingDistance}/${perceptualResult.maxDistance}${dctNote}${ssimNote}`;
                recommendations.push('Visual styling has changed but page structure is the same. This may be a CSS/theme change.');
                recommendations.push('Run with updateBaseline: true if the visual change is intentional.');
            }

            const result: SmartVisualResult = {
                passed,
                verdict,
                pixelResult: {
                    passed: pixelResult.passed, diffPercentage: pixelResult.diffPercentage,
                    ...(pixelResult.changedPixels !== undefined ? { changedPixels: pixelResult.changedPixels, totalPixels: pixelResult.totalPixels, changedArea: pixelResult.changedArea ?? null, sizeChanged: !!pixelResult.sizeChanged } : {}),
                },
                perceptualResult: {
                    passed: perceptualResult.passed,
                    hammingDistance: perceptualResult.hammingDistance,
                    maxDistance: perceptualResult.maxDistance
                },
                perceptualDctResult,
                ssimResult,
                structuralResult: {
                    passed: structuralResult.passed,
                    ariaChanges: structuralResult.ariaChanges,
                    layoutChanges: structuralResult.layoutChanges
                },
                message,
                recommendations,
                snapshot: snapshotName,
                timestamp: new Date().toISOString(),
                ...this.currentScenario(),
                ...(pixelResult.baselineCreated ? { baselineCreated: true } : {}),
                files: {
                    baseline: `baseline/${snapshotName}.png`,
                    actual: `actual/${snapshotName}.png`,
                    ...(pixelResult.diffFile ? { diff: `diff/${pixelResult.diffFile}` } : {}),
                },
            };

            // Save combined result
            const resultPath = path.join(this.diffDir, `${snapshotName}.smart-result.json`);
            fs.writeFileSync(resultPath, JSON.stringify(result, null, 2));
            recordRunResult('visual', snapshotName, { ...result, visualDir: path.relative(process.cwd(), this.baseDir).split(path.sep).join('/') });

            if (passed) {
                CSReporter.pass(message);
                CSReporter.endStep('pass');
            } else {
                CSReporter.fail(message);
                for (const rec of recommendations) {
                    CSReporter.info(`  Recommendation: ${rec}`);
                }
                CSReporter.endStep('fail');
            }

            return result;
        } catch (error: any) {
            CSReporter.fail(`Smart visual comparison error: ${error.message}`);
            CSReporter.endStep('fail');
            throw error;
        }
    }

    /**
     * Simple pixel-level hash comparison using SHA-256 of the screenshot buffer.
     * This provides a quick identical/not-identical check without full pixel diff.
     */
    private async comparePixelHash(
        page: Page,
        snapshotName: string,
        options?: SmartVisualOptions
    ): Promise<PixelComparison> {
        const screenshotBuffer = await page.screenshot({
            fullPage: options?.fullPage !== false,
            type: 'png'
        });

        const currentHash = crypto.createHash('sha256').update(screenshotBuffer).digest('hex');

        // Save actual screenshot
        const actualPath = path.join(this.actualDir, `${snapshotName}.png`);
        fs.writeFileSync(actualPath, screenshotBuffer);

        // Check baseline
        const baselineHashPath = path.join(this.baselineDir, `${snapshotName}.pixel-hash`);
        const baselinePngPath = path.join(this.baselineDir, `${snapshotName}.png`);

        return this.comparePixels(snapshotName, screenshotBuffer, currentHash);
    }

    /**
     * Compare a screenshot with its baseline picture pixel by pixel (PNG files of the same picture can differ
     * byte for byte), writing the diff picture (changed pixels red) to diff/<name>.diff.png. No baseline: the
     * screenshot becomes it.
     */
    private comparePixels(name: string, screenshot: Buffer, hash: string): PixelComparison {
        const baselineHashPath = path.join(this.baselineDir, `${name}.pixel-hash`);
        const baselinePngPath = path.join(this.baselineDir, `${name}.png`);
        const diffName = `${name}.diff.png`;
        const diffPath = path.join(this.diffDir, diffName);
        // A diff picture from an earlier comparison does not belong to this one.
        if (fs.existsSync(diffPath)) fs.unlinkSync(diffPath);

        if (!fs.existsSync(baselineHashPath)) {
            fs.writeFileSync(baselineHashPath, hash);
            fs.writeFileSync(baselinePngPath, screenshot);
            CSReporter.warn(`Visual baseline created for: ${name} (review it: it passed without a comparison)`);
            return { passed: true, diffPercentage: 0, baselineCreated: true };
        }
        if (hash === fs.readFileSync(baselineHashPath, 'utf-8').trim()) return { passed: true, diffPercentage: 0, changedPixels: 0, exact: true };
        if (!fs.existsSync(baselinePngPath)) return { passed: false, diffPercentage: 100 };
        try {
            const diff = diffImages(decodePng(fs.readFileSync(baselinePngPath)), decodePng(screenshot), this.config.getNumber('VISUAL_AI_PIXEL_THRESHOLD', 0.1));
            if (diff.changedPixels > 0) fs.writeFileSync(diffPath, encodePng(diff.image));
            return {
                passed: diff.changedPixels === 0, diffPercentage: diff.percent,
                changedPixels: diff.changedPixels, totalPixels: diff.totalPixels, changedArea: diff.box, sizeChanged: diff.sizeChanged,
                ...(diff.changedPixels > 0 ? { diffFile: diffName } : {}),
            };
        } catch (e: any) {
            CSReporter.warn(`Could not compare the pixels of '${name}': ${e.message}`);
            return { passed: false, diffPercentage: 100 };
        }
    }

    /** The scenario and feature running (for reviewing a result later). */
    private currentScenario(): { scenario?: string; feature?: string } {
        return currentScenario();
    }

    // =========================================================================
    // 4. REGION-BASED COMPARISON
    // =========================================================================

    /**
     * Compare only a specific region of the page identified by a CSS selector.
     * Gets the element's bounding box and clips the comparison to that region.
     *
     * @param page - Playwright Page instance
     * @param snapshotName - Name for the snapshot baseline
     * @param regionSelector - CSS selector for the region to compare
     * @param options - Smart visual options
     */
    public async compareRegion(
        page: Page,
        snapshotName: string,
        regionSelector: string,
        options?: SmartVisualOptions
    ): Promise<SmartVisualResult> {
        CSReporter.startStep(`Region comparison: ${snapshotName} (${regionSelector})`);

        try {
            const element = page.locator(regionSelector);
            await element.waitFor({ state: 'visible', timeout: options?.timeout || 10000 });

            const boundingBox = await element.boundingBox();
            if (!boundingBox) {
                throw new Error(`Element '${regionSelector}' has no bounding box (not visible or zero size)`);
            }

            // Use the region name to avoid conflicts with full-page baselines
            const regionName = `${snapshotName}_region_${regionSelector.replace(/[^a-zA-Z0-9]/g, '_')}`;

            // Run perceptual comparison with clip
            const perceptualResult = await this.comparePerceptual(page, regionName, {
                hashSize: options?.perceptual?.hashSize,
                threshold: options?.perceptual?.threshold,
                clip: {
                    x: boundingBox.x,
                    y: boundingBox.y,
                    width: boundingBox.width,
                    height: boundingBox.height
                }
            });

            // Structural comparison of the region only (its accessibility tree, its elements' positions within it)
            const structuralResult = await this.compareStructural(page, regionName, {
                ignorePositionChanges: options?.structural?.ignorePositionChanges,
                layoutTolerance: options?.structural?.layoutTolerance,
                ignoreRoles: options?.structural?.ignoreRoles,
                scope: regionSelector,
            });

            // Run pixel hash for the region
            const regionScreenshot = await page.screenshot({
                type: 'png',
                clip: {
                    x: boundingBox.x,
                    y: boundingBox.y,
                    width: boundingBox.width,
                    height: boundingBox.height
                }
            });
            const regionHash = crypto.createHash('sha256').update(regionScreenshot).digest('hex');
            fs.writeFileSync(path.join(this.actualDir, `${regionName}.png`), regionScreenshot);
            const pixels = this.comparePixels(regionName, regionScreenshot, regionHash);
            const pixelPassed = pixels.passed;
            const diffPercentage = pixels.diffPercentage;

            // Determine verdict using same logic as compareSmartVisual
            let verdict: SmartVisualResult['verdict'];
            let passed: boolean;
            let message: string;
            const recommendations: string[] = [];

            // As for a whole page: the region's structure first (an alt text or label changed inside it fails it,
            // even when the picture is the same), then the pictures.
            if (pixels.baselineCreated) {
                verdict = 'identical';
                passed = true;
                message = `No baseline for region '${regionSelector}' in '${snapshotName}': this screenshot is now the baseline (review it)`;
            } else if (!structuralResult.passed) {
                verdict = 'structural_change';
                passed = false;
                message = `Region '${regionSelector}' has structural changes (${structuralResult.ariaChanges.length} aria, ${structuralResult.layoutChanges.length} layout)`;
                recommendations.push('Structural changes detected in the specified region.');
            } else if (pixelPassed) {
                verdict = pixels.exact ? 'identical' : 'cosmetic_only';
                passed = true;
                message = pixels.exact ? `Region '${regionSelector}' in '${snapshotName}' is identical` : `Region '${regionSelector}' in '${snapshotName}' differs only by rendering noise`;
            } else if (perceptualResult.passed) {
                verdict = 'cosmetic_only';
                passed = true;
                message = `Region '${regionSelector}' has cosmetic-only changes`;
            } else {
                verdict = 'visual_change';
                passed = false;
                message = `Region '${regionSelector}' has visual changes, structure intact`;
                recommendations.push('Visual changes detected in the specified region.');
            }
            // A region baseline saved with the whole page's structure: upgraded to the region's own when the
            // region's picture is the same (nothing changed in it); until then the pictures decide.
            if (structuralResult.olderBaseline && pixels.exact) {
                for (const ext of ['.structural.json', '.aria.yaml']) {
                    const from = path.join(this.actualDir, `${regionName}${ext}`);
                    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(this.baselineDir, `${regionName}${ext}`));
                }
                CSReporter.warn(`Region '${regionSelector}': its structural baseline was page-wide; it now holds the region's own structure (taken from this run, whose picture matched exactly)`);
            }

            const result: SmartVisualResult = {
                passed,
                verdict,
                pixelResult: {
                    passed: pixelPassed, diffPercentage,
                    ...(pixels.changedPixels !== undefined ? { changedPixels: pixels.changedPixels, totalPixels: pixels.totalPixels, changedArea: pixels.changedArea ?? null, sizeChanged: !!pixels.sizeChanged } : {}),
                },
                perceptualResult: {
                    passed: perceptualResult.passed,
                    hammingDistance: perceptualResult.hammingDistance,
                    maxDistance: perceptualResult.maxDistance
                },
                structuralResult: {
                    passed: structuralResult.passed,
                    ariaChanges: structuralResult.ariaChanges,
                    layoutChanges: structuralResult.layoutChanges
                },
                message,
                recommendations,
                snapshot: regionName,
                timestamp: new Date().toISOString(),
                ...this.currentScenario(),
                ...(pixels.baselineCreated ? { baselineCreated: true } : {}),
                files: { baseline: `baseline/${regionName}.png`, actual: `actual/${regionName}.png`, ...(pixels.diffFile ? { diff: `diff/${pixels.diffFile}` } : {}) },
            };
            fs.writeFileSync(path.join(this.diffDir, `${regionName}.smart-result.json`), JSON.stringify(result, null, 2));
            recordRunResult('visual', regionName, { ...result, region: regionSelector, visualDir: path.relative(process.cwd(), this.baseDir).split(path.sep).join('/') });

            if (passed) {
                CSReporter.pass(message);
                CSReporter.endStep('pass');
            } else {
                CSReporter.fail(message);
                CSReporter.endStep('fail');
            }

            return result;
        } catch (error: any) {
            CSReporter.fail(`Region comparison error: ${error.message}`);
            CSReporter.endStep('fail');
            throw error;
        }
    }

    // =========================================================================
    // 5. BASELINE MANAGEMENT
    // =========================================================================

    /**
     * Update all baseline types (pixel hash, perceptual hash, structural)
     * for a given snapshot name.
     */
    public async updateSmartBaseline(
        page: Page,
        snapshotName: string,
        options?: SmartVisualOptions
    ): Promise<void> {
        CSReporter.startStep(`Updating smart baselines: ${snapshotName}`);

        try {
            const hashSize = options?.perceptual?.hashSize || 8;
            const ignoreRoles = options?.structural?.ignoreRoles || [];

            // 1. Pixel hash baseline
            const screenshotBuffer = await page.screenshot({
                fullPage: options?.fullPage !== false,
                type: 'png'
            });
            const pixelHash = crypto.createHash('sha256').update(screenshotBuffer).digest('hex');
            fs.writeFileSync(path.join(this.baselineDir, `${snapshotName}.pixel-hash`), pixelHash);
            fs.writeFileSync(path.join(this.baselineDir, `${snapshotName}.png`), screenshotBuffer);
            // Scores learned against the old picture no longer apply.
            if (fs.existsSync(path.resolve(process.cwd(), this.config.get('VISUAL_AI_BASELINE_STORE_DIR', '.cs-visual-baseline-store'), 'baseline-tolerances.json'))) CSVisualBaselineStore.getInstance().reset(snapshotName);
            // The last run's picture is this one; an earlier comparison (and its diff) no longer applies.
            fs.writeFileSync(path.join(this.actualDir, `${snapshotName}.png`), screenshotBuffer);
            for (const f of [`${snapshotName}.diff.png`, `${snapshotName}.smart-result.json`, `${snapshotName}.structural-diff.json`]) {
                const p = path.join(this.diffDir, f);
                if (fs.existsSync(p)) fs.unlinkSync(p);
            }

            // 2. Perceptual hash baseline
            const perceptualHash = await this.computePerceptualHash(page, hashSize);
            const perceptualData: PerceptualBaseline = {
                hash: perceptualHash,
                hashSize,
                timestamp: new Date().toISOString()
            };
            fs.writeFileSync(
                path.join(this.baselineDir, `${snapshotName}.phash`),
                JSON.stringify(perceptualData, null, 2)
            );

            // 3. Structural baseline (aria snapshot + layout)
            const ariaSnapshot = await page.locator('body').ariaSnapshot();
            const layoutElements = await this.captureLayoutElements(page, ignoreRoles);
            const structuralData: StructuralBaseline = {
                ariaSnapshot,
                layoutElements,
                timestamp: new Date().toISOString()
            };
            fs.writeFileSync(
                path.join(this.baselineDir, `${snapshotName}.structural.json`),
                JSON.stringify(structuralData, null, 2)
            );
            fs.writeFileSync(
                path.join(this.baselineDir, `${snapshotName}.aria.yaml`),
                ariaSnapshot
            );

            CSReporter.pass(`Smart baselines updated for: ${snapshotName}`);
            CSReporter.endStep('pass');
        } catch (error: any) {
            CSReporter.fail(`Failed to update smart baselines: ${error.message}`);
            CSReporter.endStep('fail');
            throw error;
        }
    }

    // =========================================================================
    // UTILITY
    // =========================================================================

    /**
     * Check whether a smart visual change is cosmetic only (no structural changes).
     * Useful for assertions like "any visual changes should be cosmetic only".
     */
    public async assertCosmeticOnly(
        page: Page,
        snapshotName: string,
        options?: SmartVisualOptions
    ): Promise<SmartVisualResult> {
        const result = await this.compareSmartVisual(page, snapshotName, options);

        if (result.verdict === 'structural_change') {
            throw new Error(
                `Expected cosmetic-only changes for '${snapshotName}', but structural changes were detected: ${result.message}`
            );
        }

        return result;
    }

    /**
     * Reset the singleton instance (useful for testing).
     */
    public static resetInstance(): void {
        CSVisualAITesting.instance = undefined as any;
    }
}
