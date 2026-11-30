// Lazy load Playwright and BrowserManager for performance
// import { Page, Locator, ElementHandle, FrameLocator, JSHandle } from '@playwright/test';
// import { CSBrowserManager } from '../browser/CSBrowserManager';
type Page = any;
type Locator = any;
type ElementHandle = any;
type FrameLocator = any;
type JSHandle = any;
let CSBrowserManager: any = null;

import { CSConfigurationManager } from '../core/CSConfigurationManager';
import { CSReporter } from '../reporter/CSReporter';
import { CSSelfHealingEngine } from '../self-healing/CSSelfHealingEngine';
import { CSFrameResolver, FrameInput } from './CSFrameResolver';
import { parseRoleSelector } from './CSRoleSelector';
import { boundedNameSegment } from '../utils/CSArtifactNaming';

// Lazy load smart wait engine to avoid circular dependencies
let CSSmartWaitEngine: any = null;

// ============================================================================
// v1.43.4 — Upload-side step tracking
// ----------------------------------------------------------------------------
// When setInputFiles() succeeds, copy each uploaded source file (or inline
// buffer) into <reportRun>/uploads/<filename> and register it on the current
// step so the HTML report can render a per-step "Files" tab with a working
// download link. Failures here MUST NOT break the upload itself — every path
// is wrapped and swallowed.
// ============================================================================
function trackStepUploads(
    files: string | string[]
         | { name: string; mimeType: string; buffer: Buffer }
         | Array<{ name: string; mimeType: string; buffer: Buffer }>
): void {
    const fs = require('fs');
    const path = require('path');

    let uploadsDir: string;
    try {
        const { CSTestResultsManager } = require('../reporter/CSTestResultsManager');
        const dirs = CSTestResultsManager.getInstance().getDirectories();
        uploadsDir = path.join(dirs.base, 'uploads');
        if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
    } catch (_e) {
        return;
    }

    const list = Array.isArray(files) ? files : [files];
    const { CSScenarioContext } = require('../bdd/CSScenarioContext');
    const ctx = CSScenarioContext.getInstance();

    for (const entry of list) {
        try {
            if (typeof entry === 'string') {
                if (!fs.existsSync(entry)) continue;
                const fileName = path.basename(entry);
                const dest = path.join(uploadsDir, fileName);
                try { fs.copyFileSync(entry, dest); } catch (_e) {}
                const sizeBytes = (() => { try { return fs.statSync(dest).size; } catch (_e) { return undefined; } })();
                ctx.addStepFile('upload', dest, fileName, sizeBytes);
            } else if (entry && (entry as any).buffer) {
                const inline = entry as { name: string; mimeType: string; buffer: Buffer };
                const fileName = inline.name || `upload-${Date.now()}.bin`;
                const dest = path.join(uploadsDir, fileName);
                try { fs.writeFileSync(dest, inline.buffer); } catch (_e) {}
                ctx.addStepFile('upload', dest, fileName, inline.buffer?.length);
            }
        } catch (_e) {
            // Tracking failures are silently ignored.
        }
    }
}

// ============================================
// COMPLETE TYPE DEFINITIONS FOR ALL OPTIONS
// ============================================

export interface ClickOptions {
    button?: 'left' | 'right' | 'middle';
    clickCount?: number;
    delay?: number;
    force?: boolean;
    modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
    noWaitAfter?: boolean;
    position?: { x: number; y: number };
    timeout?: number;
    trial?: boolean;
    /** @since Playwright 1.57 - Number of intermediate mousemove events during click */
    steps?: number;
}

export interface DblClickOptions extends ClickOptions {}

export interface FillOptions {
    force?: boolean;
    noWaitAfter?: boolean;
    timeout?: number;
}

export interface HoverOptions {
    force?: boolean;
    modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
    position?: { x: number; y: number };
    timeout?: number;
    trial?: boolean;
    delay?: number;
    noWaitAfter?: boolean;
}

export interface TapOptions {
    force?: boolean;
    modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
    noWaitAfter?: boolean;
    position?: { x: number; y: number };
    timeout?: number;
    trial?: boolean;
    delay?: number;
    clickCount?: number;
}

export interface DragToOptions {
    force?: boolean;
    noWaitAfter?: boolean;
    sourcePosition?: { x: number; y: number };
    targetPosition?: { x: number; y: number };
    timeout?: number;
    trial?: boolean;
    /** @since Playwright 1.57 - Number of intermediate mousemove events during drag */
    steps?: number;
}

export interface PressOptions {
    delay?: number;
    noWaitAfter?: boolean;
    timeout?: number;
}

export interface PressSequentiallyOptions {
    delay?: number;
    noWaitAfter?: boolean;
    timeout?: number;
}

export interface TypeOptions extends PressSequentiallyOptions {}

export interface SelectOptionOptions {
    force?: boolean;
    noWaitAfter?: boolean;
    timeout?: number;
}

export interface CheckOptions {
    force?: boolean;
    noWaitAfter?: boolean;
    position?: { x: number; y: number };
    timeout?: number;
    trial?: boolean;
}

export interface UncheckOptions extends CheckOptions {}
export interface SetCheckedOptions extends CheckOptions {}

export interface SetInputFilesOptions {
    noWaitAfter?: boolean;
    timeout?: number;
}

export interface SelectTextOptions {
    force?: boolean;
    timeout?: number;
}

export interface ScrollIntoViewOptions {
    timeout?: number;
}

export interface ScreenshotOptions {
    animations?: 'disabled' | 'allow';
    caret?: 'hide' | 'initial';
    mask?: Locator[];
    maskColor?: string;
    omitBackground?: boolean;
    path?: string;
    quality?: number;
    scale?: 'css' | 'device';
    timeout?: number;
    type?: 'png' | 'jpeg';
    fullPage?: boolean;
    clip?: { x: number; y: number; width: number; height: number };
}

export interface WaitForOptions {
    state?: 'attached' | 'detached' | 'visible' | 'hidden';
    timeout?: number;
}

export interface BoundingBoxOptions {
    timeout?: number;
}

export interface GetAttributeOptions {
    timeout?: number;
}

export interface InnerHTMLOptions {
    timeout?: number;
}

export interface InnerTextOptions {
    timeout?: number;
}

export interface InputValueOptions {
    timeout?: number;
}

export interface TextContentOptions {
    timeout?: number;
}

export interface IsCheckedOptions {
    timeout?: number;
}

export interface IsDisabledOptions {
    timeout?: number;
}

export interface IsEditableOptions {
    timeout?: number;
}

export interface IsEnabledOptions {
    timeout?: number;
}

export interface IsHiddenOptions {
    timeout?: number;
}

export interface IsVisibleOptions {
    timeout?: number;
}

export interface DispatchEventOptions {
    timeout?: number;
}

export interface EvaluateOptions {
    timeout?: number;
}

export interface EvaluateHandleOptions {
    timeout?: number;
}

export interface FocusOptions {
    timeout?: number;
}

export interface BlurOptions {
    timeout?: number;
}

export interface ClearOptions {
    force?: boolean;
    noWaitAfter?: boolean;
    timeout?: number;
}

export interface FilterOptions {
    has?: Locator;
    hasNot?: Locator;
    hasNotText?: string | RegExp;
    hasText?: string | RegExp;
}

export interface GetByAltTextOptions {
    exact?: boolean;
}

export interface GetByLabelOptions {
    exact?: boolean;
}

export interface GetByPlaceholderOptions {
    exact?: boolean;
}

export interface GetByRoleOptions {
    checked?: boolean;
    disabled?: boolean;
    exact?: boolean;
    expanded?: boolean;
    includeHidden?: boolean;
    level?: number;
    name?: string | RegExp;
    pressed?: boolean;
    selected?: boolean;
}

export interface GetByTextOptions {
    exact?: boolean;
}

export interface GetByTitleOptions {
    exact?: boolean;
}

export interface LocatorOptions {
    has?: Locator;
    hasNot?: Locator;
    hasNotText?: string | RegExp;
    hasText?: string | RegExp;
}

/**
 * Frame selector options for elements inside iframes
 */
export interface FrameSelector {
    /** XPath selector for iframe */
    xpath?: string;
    /** CSS selector for iframe */
    css?: string;
    /** ID of the iframe (resolves to #id) */
    id?: string;
    /** Name attribute of the iframe */
    name?: string;
    /** Title attribute of the iframe */
    title?: string;
    /** Test ID for the iframe (uses Playwright's getByTestId) */
    testId?: string;
    /** Partial src URL match */
    src?: string;
    /** Index of iframe on page (0-based) */
    index?: number;
}

export interface ElementOptions {
    // Basic selectors
    css?: string;
    xpath?: string;
    text?: string;
    id?: string;
    name?: string;
    /**
     * ARIA role, optionally with the accessible name and states in Playwright's role selector syntax:
     * 'button', 'button[name="Pay"]' (contains, any case), 'button[name="Pay"s]' (exact),
     * 'heading[name=/^Orders/][level=2]', 'checkbox[name="I agree"][checked]'. Also as 'role:…' in alternativeLocators.
     */
    role?: string;
    testId?: string;
    /** The label of a form field (getByLabel). */
    label?: string;
    /** The placeholder of a field (getByPlaceholder). */
    placeholder?: string;
    /** The title attribute (getByTitle). */
    title?: string;
    /** The alt text of an image (getByAltText). */
    alt?: string;
    /** Class name(s), separated by spaces: an element with all of them. */
    className?: string;

    /** Where the element is declared (set by @CSGetElement): reported with a healed locator. */
    source?: { pageClass?: string; property?: string };

    // Position and hierarchy
    /** Search inside this element (a CSS selector, or xpath=…). */
    parent?: string;
    /** The element inside the found one (a CSS selector, or xpath=…). */
    child?: string;
    /** Which match (0 = the first) when several elements match. */
    index?: number;
    nth?: number;
    first?: boolean;
    last?: boolean;

    // Element metadata
    description?: string;
    tags?: string[];

    // Wait options
    timeout?: number;
    waitForVisible?: boolean;
    waitForEnabled?: boolean;
    /** Visible and enabled. */
    waitForClickable?: boolean;
    /** Not moving (its position stays the same between two checks). */
    waitForStable?: boolean;

    // Behavior options
    scrollIntoView?: boolean;
    /** Same as scrollIntoView. */
    scroll?: boolean | 'center' | 'nearest';
    retryCount?: number;
    selfHeal?: boolean;
    alternativeLocators?: string[];
    screenshot?: boolean;
    highlight?: boolean;
    force?: boolean;

    // Pre-existing Playwright Locator (for AI Step Engine bridge)
    // When provided, getLocator() returns this directly instead of building from selectors
    locator?: any;

    // Performance
    measurePerformance?: boolean;

    // Debugging
    debug?: boolean;

    // Frame/Iframe support
    /**
     * Frame selector for elements inside iframes.
     * - Single frame: string (auto-detects xpath/css) or FrameSelector object.
     * - Nested frames: array of strings / FrameSelector objects, outermost first.
     *   Every entry is resolved independently, so strategies may be freely mixed.
     *
     * @example
     * // Single frame
     * frame: '//iframe[@title="Payment"]'
     * frame: { title: 'Payment Gateway' }
     *
     * // Nested frames (outer -> inner)
     * frame: ['#mainContent', '//iframe[@title="Payment Gateway"]']
     * frame: [
     *     { id: 'appShell' },
     *     { name: 'workspaceFrame' },
     *     { title: 'Document Editor' },
     *     { index: 0 }
     * ]
     */
    frame?: string | FrameSelector | Array<string | FrameSelector>;
}

/**
 * Options bag accepted by every {@link CSElementFactory} `createX` method
 * (Issue #2 — options-bag overload). Lets callers configure description,
 * page, frame context, alternative locators, timeout, self-healing and
 * retry count without the legacy positional-argument awkwardness.
 *
 * Existing positional-form calls continue to work — the runtime
 * implementation discriminates by inspecting argument shapes.
 */
export interface FactoryOptions {
    /** Human-readable description for logging / reporting. */
    description?: string;
    /** Optional Playwright Page instance. Defaults to `CSBrowserManager.getInstance().getPage()`. */
    page?: Page;
    /**
     * Frame context for elements inside iframes. Single value or
     * outer-to-inner array for nested frames. See {@link ElementOptions.frame}.
     */
    frame?: string | FrameSelector | Array<string | FrameSelector>;
    /** Fallback locators tried in order if the primary fails. */
    alternativeLocators?: string[];
    /** Per-element action timeout in milliseconds. */
    timeout?: number;
    /** Enable AI-powered self-healing for missing elements. */
    selfHeal?: boolean;
    /** Number of retries when an action fails. */
    retryCount?: number;
}

/**
 * CSWebElement - Complete wrapper for ALL Playwright Locator API methods
 * Implements all 59+ Playwright methods with 200+ convenience methods
 */
export class CSWebElement {
    private _page: Page | null = null;
    private locator: Locator | null = null;
    private locatorPageRef: Page | null = null; // Track which page the locator was created for
    private description: string;
    private options: ElementOptions;
    private config: CSConfigurationManager;
    private selfHealingEngine: CSSelfHealingEngine;
    private retryCount: number;
    private actionTimeout: number;
    private performanceMetrics: Map<string, number[]> = new Map();
    private smartWaitEngine: any = null;

    // Dynamic page getter - always returns current page from browserManager
    // This ensures elements work correctly after browser switch
    private get page(): Page {
        if (!CSBrowserManager) {
            CSBrowserManager = require('../browser/CSBrowserManager').CSBrowserManager;
        }
        return CSBrowserManager.getInstance().getPage();
    }

    constructor(options: ElementOptions, page?: Page) {
        this.config = CSConfigurationManager.getInstance();
        this.selfHealingEngine = CSSelfHealingEngine.getInstance();
        this._page = page || null;
        this.options = options;
        this.description = options.description || 'Element';
        this.retryCount = options.retryCount || this.config.getNumber('ELEMENT_RETRY_COUNT', 3);
        this.actionTimeout = options.timeout || this.config.getNumber('ELEMENT_TIMEOUT', 10000);
    }

    /**
     * Get the Playwright Locator with self-healing support
     */
    /**
     * The element's locator. 'wait' (actions): the strategies are tried in order until one finds the element,
     * up to the element timeout, then self-healing, then an error. 'now' (checks such as isVisible, count): one
     * try; when nothing matches, the first strategy's locator (it matches nothing; no healing, no error).
     */
    private async getLocator(mode: 'wait' | 'now' = 'wait'): Promise<Locator> {
        const currentPage = this.page;

        // If a pre-existing locator was injected (via CSElementFactory.fromLocator bridge),
        // use it directly instead of building from selector strategies.
        // This allows the AI Step Engine to wrap accessibility-tree-matched locators
        // with framework features (smart waits, retries, self-healing, logging).
        if (this.options.locator) {
            if (this.locator && this.locatorPageRef === currentPage) {
                return this.locator;
            }
            this.locator = this.options.locator;
            this.locatorPageRef = currentPage;
            return this.locator;
        }

        // If page has changed (e.g., after browser switch), recreate locator
        if (this.locator && this.locatorPageRef === currentPage) {
            return this.locator;
        }

        // Clear stale locator if page changed
        if (this.locatorPageRef !== currentPage) {
            this.locator = null;
            this.locatorPageRef = currentPage;
        }

        // Build and try locator strategies
        const strategies = this.buildLocatorStrategies();
        const startTime = Date.now();
        const primaryStrategy = strategies[0];
        if (!primaryStrategy) throw new Error(`No locator for ${this.description}: give it an id, testId, css, xpath, text, name, role, label, placeholder, title, alt or className.`);

        // The strategy that finds the element: at once, or (actions) as soon as one does, up to the timeout.
        const find = async (): Promise<number> => {
            for (let i = 0; i < strategies.length; i++) {
                try { if (await this.createLocatorFromStrategy(strategies[i]).count() > 0) return i; } catch { /* an invalid selector: the next one */ }
            }
            return -1;
        };
        let found = await find();
        if (found < 0 && mode === 'now') {
            return this.createLocatorFromStrategy(primaryStrategy);
        }
        while (found < 0 && Date.now() - startTime < this.actionTimeout) {
            await currentPage.waitForTimeout(Math.min(250, Math.max(50, this.actionTimeout - (Date.now() - startTime))));
            found = await find();
        }
        let strategyIndex = found < 0 ? strategies.length : found;

        for (const strategy of found < 0 ? [] : [strategies[found]]) {
            try {
                const loc = this.createLocatorFromStrategy(strategy);
                if (await loc.count() > 0) {
                    this.locator = loc;

                    // Healed: none of the element's own locators found it, an alternative did. Reported
                    // (with selfHeal or not) so the page object can be updated.
                    const alternatives = this.options.alternativeLocators?.length ?? 0;
                    if (alternatives > 0 && strategyIndex >= strategies.length - alternatives && strategies.length > alternatives) {
                        // This is self-healing via alternative locator
                        const healingDuration = Date.now() - startTime;
                        CSReporter.pass(`🔧 Self-healed element "${this.description}" using ${strategy.type}: ${strategy.value}`);

                        // Record AI healing data for HTML report
                        CSReporter.recordAIHealing({
                            attempted: true,
                            success: true,
                            strategy: 'alternative',
                            confidence: 1.0, // 0.0-1.0 scale (1.0 = 100%)
                            duration: healingDuration,
                            originalLocator: primaryStrategy.value,
                            healedLocator: `${strategy.type}:${strategy.value}`,
                            attempts: strategyIndex + 1,
                            ...this.healingSource()
                        });
                    }

                    return loc;
                }
            } catch {
                // Strategy failed (the element went away meanwhile)
            }
        }

        // Try self-healing if enabled
        if (this.options.selfHeal) {
            CSReporter.info(`Attempting self-healing for ${this.description}`);
            const healingResult = await this.selfHealingEngine.heal(
                this.page,
                primaryStrategy.value,
                this.options.alternativeLocators,
                this.description
            );

            if (healingResult.success && healingResult.healedLocator) {
                this.locator = this.page.locator(healingResult.healedLocator);
                const healingDuration = Date.now() - startTime;

                CSReporter.pass(`🤖 AI-healed element "${this.description}" using ${healingResult.strategy} strategy: ${healingResult.healedLocator}`);

                // Record AI healing data for HTML report
                CSReporter.recordAIHealing({
                    attempted: true,
                    success: true,
                    strategy: healingResult.strategy || 'unknown',
                    confidence: (healingResult.confidence || 70) / 100, // Convert 0-100 to 0.0-1.0
                    duration: healingDuration,
                    originalLocator: primaryStrategy.value,
                    healedLocator: healingResult.healedLocator,
                    attempts: strategies.length + 1,
                    ...this.healingSource()
                });

                return this.locator;
            }
        }

        // notFound: the element was waited for already, so the action is not retried
        throw Object.assign(new Error(`Unable to locate element: ${this.description} (${strategies.map((x) => `${x.type}: ${x.value}`).join(', ')}) within ${this.actionTimeout} ms`), { notFound: true });
    }

    /** The element and where it is declared, for a healing record. */
    private healingSource(): { element: string; pageClass?: string; property?: string } {
        return { element: this.description, ...(this.options.source?.pageClass ? { pageClass: this.options.source.pageClass } : {}), ...(this.options.source?.property ? { property: this.options.source.property } : {}) };
    }

    private buildLocatorStrategies(): Array<{ type: string; value: string }> {
        const strategies = [];
        
        if (this.options.id) strategies.push({ type: 'id', value: idSelector(this.options.id) });
        if (this.options.testId) strategies.push({ type: 'testId', value: this.options.testId });
        if (this.options.css) strategies.push({ type: 'css', value: this.options.css });
        if (this.options.xpath) strategies.push({ type: 'xpath', value: this.options.xpath });
        if (this.options.text) strategies.push({ type: 'text', value: this.options.text });
        if (this.options.name) strategies.push({ type: 'name', value: `[name="${cssString(this.options.name)}"]` });
        if (this.options.role) strategies.push({ type: 'role', value: this.options.role });
        if (this.options.label) strategies.push({ type: 'label', value: this.options.label });
        if (this.options.placeholder) strategies.push({ type: 'placeholder', value: this.options.placeholder });
        if (this.options.title) strategies.push({ type: 'title', value: this.options.title });
        if (this.options.alt) strategies.push({ type: 'alt', value: this.options.alt });
        if (this.options.className) strategies.push({ type: 'css', value: classSelector(this.options.className) });
        
        // Add alternative locators with proper type detection
        if (this.options.alternativeLocators) {
            this.options.alternativeLocators.forEach(loc => {
                const strategy = this.parseAlternativeLocator(loc);
                strategies.push(strategy);
            });
        }
        
        return strategies;
    }

    private parseAlternativeLocator(locator: string): { type: string; value: string } {
        if (locator.startsWith('xpath:')) {
            return { type: 'xpath', value: locator.substring(6) };
        } else if (locator.startsWith('css:')) {
            return { type: 'css', value: locator.substring(4) };
        } else if (locator.startsWith('text:')) {
            return { type: 'text', value: locator.substring(5) };
        } else if (locator.startsWith('testId:')) {
            return { type: 'testId', value: locator.substring(7) };
        } else if (locator.startsWith('role:')) {
            return { type: 'role', value: locator.substring(5) };
        } else if (locator.startsWith('placeholder:')) {
            return { type: 'placeholder', value: locator.substring(12) };
        } else if (locator.startsWith('id:')) {
            return { type: 'id', value: idSelector(locator.substring(3)) };
        } else if (locator.startsWith('name:')) {
            return { type: 'name', value: `[name="${cssString(locator.substring(5))}"]` };
        } else if (locator.startsWith('label:')) {
            return { type: 'label', value: locator.substring(6) };
        } else if (locator.startsWith('title:')) {
            return { type: 'title', value: locator.substring(6) };
        } else if (locator.startsWith('alt:')) {
            return { type: 'alt', value: locator.substring(4) };
        } else if (locator.startsWith('class:')) {
            return { type: 'css', value: classSelector(locator.substring(6)) };
        } else {
            // Default to CSS
            return { type: 'css', value: locator };
        }
    }

    private createLocatorFromStrategy(strategy: { type: string; value: string }): Locator {
        let loc = this.createBaseLocator(strategy);
        const o = this.options;
        if (o.child) loc = loc.locator(o.child);
        const index = o.index ?? o.nth;
        if (typeof index === 'number') loc = loc.nth(index);
        else if (o.first) loc = loc.first();
        else if (o.last) loc = loc.last();
        return loc;
    }

    private createBaseLocator(strategy: { type: string; value: string }): Locator {
        // Get the locator context (page, frameLocator, or the parent element)
        const context = this.getLocatorContext() as any;
        // Within a parent: every strategy searches inside it.
        const scoped = !!this.options.parent;
        switch (strategy.type) {
            case 'label': return context.getByLabel(strategy.value);
            case 'title': return context.getByTitle(strategy.value);
            case 'alt': return context.getByAltText(strategy.value);
        }
        if (scoped) {
            switch (strategy.type) {
                case 'xpath': return context.locator(`xpath=${strategy.value.startsWith('/') && !strategy.value.startsWith('.') ? `.${strategy.value}` : strategy.value}`);
                case 'text': return context.getByText(strategy.value);
                case 'testId': return context.getByTestId(strategy.value);
                case 'placeholder': return context.getByPlaceholder(strategy.value);
                case 'role': { const parsed = parseRoleSelector(strategy.value); return parsed ? context.getByRole(parsed.role as any, parsed.options) : context.getByRole(strategy.value as any); }
                default: return context.locator(strategy.value);
            }
        }

        switch (strategy.type) {
            case 'id':
            case 'css':
            case 'name':
                return context.locator(strategy.value);
            case 'xpath':
                return context.locator(`xpath=${strategy.value}`);
            case 'text':
                // FrameLocator doesn't have getByText, use locator with text selector
                if (this.options.frame) {
                    return context.locator(`text=${strategy.value}`);
                }
                return this.page.getByText(strategy.value);
            case 'testId':
                // FrameLocator doesn't have getByTestId, use locator with data-testid
                if (this.options.frame) {
                    return context.locator(`[data-testid="${strategy.value}"]`);
                }
                return this.page.getByTestId(strategy.value);
            case 'role': {
                // Role + accessible name (role: 'button[name="Pay"]'): Playwright's getByRole, which pages and
                // frame locators both have, so it works inside frames too.
                const parsed = parseRoleSelector(strategy.value);
                if (parsed) {
                    return context.getByRole(parsed.role as any, parsed.options);
                }
                // A plain role: as before.
                if (this.options.frame) {
                    return context.locator(`[role="${strategy.value}"]`);
                }
                return this.page.getByRole(strategy.value as any);
            }
            case 'placeholder':
                // FrameLocator doesn't have getByPlaceholder, use locator with placeholder
                if (this.options.frame) {
                    return context.locator(`[placeholder="${strategy.value}"]`);
                }
                return this.page.getByPlaceholder(strategy.value);
            default:
                return context.locator(strategy.value);
        }
    }

    /**
     * Get the locator context - either page or a chained FrameLocator if frame
     * is specified. Accepts either a single frame or an outer-to-inner array
     * for nested iframes; each level is resolved independently.
     *
     * Delegates to {@link CSFrameResolver} for selector resolution so the
     * logic stays in lockstep with {@link CSFramePage}.
     */
    private getLocatorContext(): Page | FrameLocator | Locator {
        const inParent = (ctx: any) => (this.options.parent ? ctx.locator(this.options.parent) : ctx);
        if (!this.options.frame) {
            return inParent(this.page);
        }

        const resolved = CSFrameResolver.resolveChain(this.options.frame);
        let ctx: any = this.page;
        for (const sel of resolved) {
            ctx = ctx.frameLocator(sel);
        }
        CSReporter.debug(
            resolved.length === 1
                ? `Using frame context: ${resolved[0]}`
                : `Using nested frame context (${resolved.length} levels): ${resolved.join(' >> ')}`
        );
        return inParent(ctx);
    }

    /**
     * Execute action with retry logic, reporting, performance tracking, and smart waits
     * Smart waits are optional and gracefully degrade if not available
     * Smart waits are skipped for read-only operations (textContent, getAttribute, etc.)
     */
    /**
     * A value typed into an element whose name says it holds a secret (password, token, PIN…): registered with the
     * masker, so it is masked in this action's log line and everywhere after (logs, reports).
     */
    private noteTypedSecret(value: string): void {
        if (!value) return;
        try {
            const masker = require('../utils/CSSecretMasker').CSSecretMasker.getInstance(); // eslint-disable-line @typescript-eslint/no-var-requires
            const what = `${this.description} ${this.options?.css ?? ''} ${this.options?.xpath ?? ''} ${this.options?.id ?? ''} ${this.options?.name ?? ''}`;
            if (masker.isSensitiveFieldName(what) || /\bpin\b|otp|passcode|cvv/i.test(what)) masker.registerDecryptedValue(value);
        } catch { /* best effort */ }
    }

    private async executeAction<T>(
        actionName: string,
        action: () => Promise<T>,
        options?: { screenshot?: boolean; measurePerformance?: boolean; skipSmartWait?: boolean }
    ): Promise<T> {
        const startTime = Date.now();
        CSReporter.info(`Executing ${actionName} on ${this.description}`);

        // Skip smart wait for read-only actions (no DOM changes expected)
        const isReadOnly = this.isReadOnlyAction(actionName);

        // Get smart wait engine (lazy loaded, returns null if not available)
        // Skip for read-only operations - they don't need DOM stability checks
        const smartWait = (options?.skipSmartWait || isReadOnly) ? null : this.getSmartWaitEngine();
        const actionType = this.getActionType(actionName);
        const selector = this.getPrimarySelector();

        let lastError: Error | null = null;

        for (let attempt = 1; attempt <= this.retryCount; attempt++) {
            try {
                // ============================================
                // SMART WAIT: Before Action (skip for read-only)
                // ============================================
                if (smartWait && smartWait.isEnabled()) {
                    try {
                        const locator = this.locator || (await this.getLocator());
                        await smartWait.beforeAction({
                            locator,
                            selector,
                            actionType,
                            timeout: this.actionTimeout
                        });
                    } catch (waitError: any) {
                        // The element is not there (after waiting for it): the action fails now
                        if (waitError?.notFound) throw waitError;
                        // Don't fail the action on wait errors - just log and proceed
                        CSReporter.debug(`Smart wait before action: ${waitError}`);
                    }
                }

                // The element's wait options (before actions that change something)
                if (!isReadOnly) await this.beforeAction();

                // Highlight element if configured
                if (this.options.highlight) {
                    await this.highlight();
                }

                // Execute the action
                const actionStartTime = Date.now();
                const result = await action();
                const actionDuration = Date.now() - actionStartTime;

                // ============================================
                // SMART WAIT: After Action (skip for read-only)
                // ============================================
                if (smartWait && smartWait.isEnabled()) {
                    try {
                        await smartWait.afterAction({
                            actionType: actionName,
                            actionDuration
                        });
                    } catch (waitError) {
                        // Don't fail on after-action wait errors
                        CSReporter.debug(`Smart wait after action: ${waitError}`);
                    }
                }

                // Track performance
                const duration = Date.now() - startTime;
                if (this.options.measurePerformance || options?.measurePerformance) {
                    this.trackPerformance(actionName, duration);
                }

                // Track action for reporting
                CSReporter.addAction(`${actionName} on ${this.description}`, 'pass', duration);

                CSReporter.pass(`${actionName} successful on ${this.description} (${duration}ms)`);

                // Take screenshot if configured. Bound the name so the full
                // path stays under Windows MAX_PATH (260) — see CSArtifactNaming.
                if (options?.screenshot || this.options.screenshot) {
                    await this.screenshot({
                        path: `screenshots/${boundedNameSegment(actionName)}_${Date.now()}.png`
                    });
                }

                return result;
            } catch (error: any) {
                lastError = error;
                const duration = Date.now() - startTime;

                // ============================================
                // SMART WAIT: Stale Element Recovery
                // ============================================
                const isStaleError = error.message?.includes('stale') ||
                                     error.message?.includes('detached') ||
                                     error.message?.includes('Element is not attached');

                if (isStaleError && smartWait?.getConfig()?.staleElementRetry) {
                    CSReporter.debug(`Stale element detected, clearing locator cache for retry`);
                    this.locator = null; // Clear cached locator to force re-query
                }

                // Track failed action for reporting (only on last attempt)
                if (attempt === this.retryCount) {
                    CSReporter.addAction(`${actionName} on ${this.description}`, 'fail', duration);
                }

                CSReporter.warn(`${actionName} failed on attempt ${attempt}/${this.retryCount}: ${error.message}`);

                // Not found after waiting the element timeout: retrying would only wait again
                if (error?.notFound) {
                    if (attempt < this.retryCount) CSReporter.addAction(`${actionName} on ${this.description}`, 'fail', duration);
                    CSReporter.fail(`${actionName} failed on ${this.description}: ${error.message}`);
                    throw error;
                }

                if (attempt < this.retryCount) {
                    await this.page.waitForTimeout(1000 * attempt); // Progressive delay
                }
            }
        }

        CSReporter.fail(`${actionName} failed on ${this.description} after ${this.retryCount} attempts: ${lastError?.message}`);
        throw lastError || new Error(`${actionName} failed`);
    }

    /** waitForVisible / waitForEnabled / waitForClickable / waitForStable and scroll, as the element asks. */
    private async beforeAction(): Promise<void> {
        const o = this.options;
        if (!(o.waitForVisible || o.waitForEnabled || o.waitForClickable || o.waitForStable || o.scrollIntoView || o.scroll)) return;
        const locator = await this.getLocator();
        const deadline = Date.now() + this.actionTimeout;
        if (o.waitForVisible || o.waitForClickable) await locator.waitFor({ state: 'visible', timeout: this.actionTimeout });
        if (o.waitForEnabled || o.waitForClickable) {
            while (!(await locator.isEnabled().catch(() => false))) {
                if (Date.now() > deadline) throw new Error(`${this.description} is not enabled within ${this.actionTimeout} ms`);
                await this.page.waitForTimeout(100);
            }
        }
        if (o.waitForStable) {
            let before = await locator.boundingBox().catch(() => null);
            for (;;) {
                await this.page.waitForTimeout(100);
                const now = await locator.boundingBox().catch(() => null);
                if (before && now && before.x === now.x && before.y === now.y && before.width === now.width && before.height === now.height) break;
                if (Date.now() > deadline) throw new Error(`${this.description} is still moving after ${this.actionTimeout} ms`);
                before = now;
            }
        }
        if (o.scrollIntoView || o.scroll) await locator.scrollIntoViewIfNeeded({ timeout: this.actionTimeout });
    }

    /** The action's options with the element's own: force, and its timeout when it has one (the call's own win). */
    private withForce<T extends object | undefined>(options: T): T {
        const own: Record<string, unknown> = {};
        if (this.options.force) own.force = true;
        if (this.options.timeout) own.timeout = this.options.timeout;
        return (Object.keys(own).length ? { ...own, ...(options ?? {}) } : options) as T;
    }

    private trackPerformance(action: string, duration: number): void {
        if (!this.performanceMetrics.has(action)) {
            this.performanceMetrics.set(action, []);
        }
        this.performanceMetrics.get(action)!.push(duration);
    }

    /**
     * Get or create smart wait engine instance (lazy loaded)
     * Thread-safe for parallel execution
     */
    private getSmartWaitEngine(): any {
        if (this.smartWaitEngine) {
            return this.smartWaitEngine;
        }

        try {
            // Lazy load the module
            if (!CSSmartWaitEngine) {
                CSSmartWaitEngine = require('../wait/CSSmartWaitEngine').CSSmartWaitEngine;
            }
            this.smartWaitEngine = CSSmartWaitEngine.create(this.page);
            return this.smartWaitEngine;
        } catch (error) {
            // If smart wait engine fails to load, return null (graceful degradation)
            CSReporter.debug(`Smart wait engine not available: ${error}`);
            return null;
        }
    }

    /**
     * Determine action type from action name
     */
    private getActionType(actionName: string): 'click' | 'fill' | 'type' | 'select' | 'hover' | 'tap' | 'other' {
        const name = actionName.toLowerCase();
        if (name.includes('click') || name.includes('press')) return 'click';
        if (name.includes('fill')) return 'fill';
        if (name.includes('type')) return 'type';
        if (name.includes('select')) return 'select';
        if (name.includes('hover')) return 'hover';
        if (name.includes('tap')) return 'tap';
        return 'other';
    }

    /**
     * Check if action is read-only (doesn't need smart wait)
     * Read operations don't need DOM stability checks
     */
    private isReadOnlyAction(actionName: string): boolean {
        const name = actionName.toLowerCase();
        return name.includes('get') ||
               name.includes('text') ||
               name.includes('inner') ||
               name.includes('attribute') ||
               name.includes('value') ||
               name.includes('count') ||
               name.includes('bounding') ||
               name.includes('screenshot');
    }

    /**
     * Get primary selector for smart wait context
     */
    private getPrimarySelector(): string | undefined {
        if (this.options.xpath) return this.options.xpath;
        if (this.options.css) return this.options.css;
        if (this.options.id) return `#${this.options.id}`;
        if (this.options.testId) return `[data-testid="${this.options.testId}"]`;
        return undefined;
    }

    // ============================================
    // 1. CLICK METHODS - Complete Implementation
    // ============================================

    /**
     * Click the element with full options support
     */
    async click(options?: ClickOptions): Promise<void> {
        return this.executeAction('Click', async () => {
            const locator = await this.getLocator();
            await locator.click(this.withForce(options));
        });
    }

    // Convenience methods for click - Individual button methods
    async clickWithLeftButton(): Promise<void> {
        CSReporter.info(`Clicking with left button on ${this.description}`);
        return this.click({ button: 'left' });
    }

    async clickWithRightButton(): Promise<void> {
        CSReporter.info(`Clicking with right button on ${this.description}`);
        return this.click({ button: 'right' });
    }

    async clickWithMiddleButton(): Promise<void> {
        CSReporter.info(`Clicking with middle button on ${this.description}`);
        return this.click({ button: 'middle' });
    }

    async clickWithPosition(x: number, y: number): Promise<void> {
        CSReporter.info(`Clicking at position (${x}, ${y}) on ${this.description}`);
        return this.click({ position: { x, y } });
    }

    // Individual modifier methods for click
    async clickWithAltKey(): Promise<void> {
        CSReporter.info(`Clicking with Alt key on ${this.description}`);
        return this.click({ modifiers: ['Alt'] });
    }

    async clickWithControlKey(): Promise<void> {
        CSReporter.info(`Clicking with Control key on ${this.description}`);
        return this.click({ modifiers: ['Control'] });
    }

    async clickWithMetaKey(): Promise<void> {
        CSReporter.info(`Clicking with Meta key on ${this.description}`);
        return this.click({ modifiers: ['Meta'] });
    }

    async clickWithShiftKey(): Promise<void> {
        CSReporter.info(`Clicking with Shift key on ${this.description}`);
        return this.click({ modifiers: ['Shift'] });
    }

    async clickWithModifiers(modifiers: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>): Promise<void> {
        CSReporter.info(`Clicking with modifiers [${modifiers.join(', ')}] on ${this.description}`);
        return this.click({ modifiers });
    }

    async clickMultipleTimes(count: number): Promise<void> {
        CSReporter.info(`Clicking ${count} times on ${this.description}`);
        return this.click({ clickCount: count });
    }

    async clickTwice(): Promise<void> {
        CSReporter.info(`Double clicking (2 times) on ${this.description}`);
        return this.click({ clickCount: 2 });
    }

    async clickThreeTimes(): Promise<void> {
        CSReporter.info(`Triple clicking (3 times) on ${this.description}`);
        return this.click({ clickCount: 3 });
    }

    async clickWithDelay(delay: number): Promise<void> {
        CSReporter.info(`Clicking with ${delay}ms delay on ${this.description}`);
        return this.click({ delay });
    }

    async clickWithForce(): Promise<void> {
        CSReporter.info(`Force clicking on ${this.description}`);
        return this.click({ force: true });
    }

    async clickWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Clicking with ${timeout}ms timeout on ${this.description}`);
        return this.click({ timeout });
    }

    async clickWithoutWaiting(): Promise<void> {
        CSReporter.info(`Clicking without waiting on ${this.description}`);
        return this.click({ noWaitAfter: true });
    }

    async clickWithTrial(): Promise<void> {
        CSReporter.info(`Trial clicking on ${this.description}`);
        return this.click({ trial: true });
    }

    async rightClick(options?: Omit<ClickOptions, 'button'>): Promise<void> {
        CSReporter.info(`Right clicking on ${this.description}`);
        return this.click({ ...options, button: 'right' });
    }

    async middleClick(options?: Omit<ClickOptions, 'button'>): Promise<void> {
        CSReporter.info(`Middle clicking on ${this.description}`);
        return this.click({ ...options, button: 'middle' });
    }

    // ============================================
    // 2. DOUBLE CLICK METHODS
    // ============================================

    async dblclick(options?: DblClickOptions): Promise<void> {
        return this.executeAction('Double click', async () => {
            const locator = await this.getLocator();
            await locator.dblclick(this.withForce(options));
        });
    }

    async dblclickWithPosition(x: number, y: number): Promise<void> {
        CSReporter.info(`Double clicking at position (${x}, ${y}) on ${this.description}`);
        return this.dblclick({ position: { x, y } });
    }

    async dblclickWithModifiers(modifiers: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>): Promise<void> {
        CSReporter.info(`Double clicking with modifiers [${modifiers.join(', ')}] on ${this.description}`);
        return this.dblclick({ modifiers });
    }

    async dblclickWithForce(): Promise<void> {
        CSReporter.info(`Force double clicking on ${this.description}`);
        return this.dblclick({ force: true });
    }

    async dblclickWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Double clicking with ${timeout}ms timeout on ${this.description}`);
        return this.dblclick({ timeout });
    }

    async dblclickWithDelay(delay: number): Promise<void> {
        CSReporter.info(`Double clicking with ${delay}ms delay on ${this.description}`);
        return this.dblclick({ delay });
    }

    // Individual button methods for dblclick
    async dblclickWithLeftButton(): Promise<void> {
        CSReporter.info(`Double clicking with left button on ${this.description}`);
        return this.dblclick({ button: 'left' });
    }

    async dblclickWithRightButton(): Promise<void> {
        CSReporter.info(`Double clicking with right button on ${this.description}`);
        return this.dblclick({ button: 'right' });
    }

    async dblclickWithMiddleButton(): Promise<void> {
        CSReporter.info(`Double clicking with middle button on ${this.description}`);
        return this.dblclick({ button: 'middle' });
    }

    // Individual modifier methods for dblclick
    async dblclickWithAltKey(): Promise<void> {
        CSReporter.info(`Double clicking with Alt key on ${this.description}`);
        return this.dblclick({ modifiers: ['Alt'] });
    }

    async dblclickWithControlKey(): Promise<void> {
        CSReporter.info(`Double clicking with Control key on ${this.description}`);
        return this.dblclick({ modifiers: ['Control'] });
    }

    async dblclickWithMetaKey(): Promise<void> {
        CSReporter.info(`Double clicking with Meta key on ${this.description}`);
        return this.dblclick({ modifiers: ['Meta'] });
    }

    async dblclickWithShiftKey(): Promise<void> {
        CSReporter.info(`Double clicking with Shift key on ${this.description}`);
        return this.dblclick({ modifiers: ['Shift'] });
    }

    async dblclickMultipleTimes(count: number): Promise<void> {
        CSReporter.info(`Double clicking ${count} times on ${this.description}`);
        return this.dblclick({ clickCount: count });
    }

    async dblclickWithTrial(): Promise<void> {
        CSReporter.info(`Trial double clicking on ${this.description}`);
        return this.dblclick({ trial: true });
    }

    async dblclickWithoutWaiting(): Promise<void> {
        CSReporter.info(`Double clicking without waiting on ${this.description}`);
        return this.dblclick({ noWaitAfter: true });
    }

    // ============================================
    // 3. TAP METHODS (Mobile)
    // ============================================

    async tap(options?: TapOptions): Promise<void> {
        return this.executeAction('Tap', async () => {
            const locator = await this.getLocator();
            await locator.tap(this.withForce(options));
        });
    }

    async tapWithPosition(x: number, y: number): Promise<void> {
        CSReporter.info(`Tapping at position (${x}, ${y}) on ${this.description}`);
        return this.tap({ position: { x, y } });
    }

    async tapWithModifiers(modifiers: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>): Promise<void> {
        CSReporter.info(`Tapping with modifiers [${modifiers.join(', ')}] on ${this.description}`);
        return this.tap({ modifiers });
    }

    async tapWithForce(): Promise<void> {
        CSReporter.info(`Force tapping on ${this.description}`);
        return this.tap({ force: true });
    }

    async tapWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Tapping with ${timeout}ms timeout on ${this.description}`);
        return this.tap({ timeout });
    }

    async tapWithDelay(delay: number): Promise<void> {
        CSReporter.info(`Tapping with ${delay}ms delay on ${this.description}`);
        return this.tap({ delay });
    }

    async tapWithTrial(): Promise<void> {
        CSReporter.info(`Trial tapping on ${this.description}`);
        return this.tap({ trial: true });
    }

    async tapWithoutWaiting(): Promise<void> {
        CSReporter.info(`Tapping without waiting on ${this.description}`);
        return this.tap({ noWaitAfter: true });
    }

    async tapMultipleTimes(count: number): Promise<void> {
        CSReporter.info(`Tapping ${count} times on ${this.description}`);
        return this.tap({ clickCount: count });
    }

    // Individual modifier methods for tap
    async tapWithAltKey(): Promise<void> {
        CSReporter.info(`Tapping with Alt key on ${this.description}`);
        return this.tap({ modifiers: ['Alt'] });
    }

    async tapWithControlKey(): Promise<void> {
        CSReporter.info(`Tapping with Control key on ${this.description}`);
        return this.tap({ modifiers: ['Control'] });
    }

    async tapWithMetaKey(): Promise<void> {
        CSReporter.info(`Tapping with Meta key on ${this.description}`);
        return this.tap({ modifiers: ['Meta'] });
    }

    async tapWithShiftKey(): Promise<void> {
        CSReporter.info(`Tapping with Shift key on ${this.description}`);
        return this.tap({ modifiers: ['Shift'] });
    }

    // ============================================
    // 4. HOVER METHODS
    // ============================================

    async hover(options?: HoverOptions): Promise<void> {
        return this.executeAction('Hover', async () => {
            const locator = await this.getLocator();
            await locator.hover(this.withForce(options));
        });
    }

    async hoverWithPosition(x: number, y: number): Promise<void> {
        CSReporter.info(`Hovering at position (${x}, ${y}) on ${this.description}`);
        return this.hover({ position: { x, y } });
    }

    async hoverWithModifiers(modifiers: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>): Promise<void> {
        CSReporter.info(`Hovering with modifiers [${modifiers.join(', ')}] on ${this.description}`);
        return this.hover({ modifiers });
    }

    async hoverWithForce(): Promise<void> {
        CSReporter.info(`Force hovering on ${this.description}`);
        return this.hover({ force: true });
    }

    async hoverWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Hovering with ${timeout}ms timeout on ${this.description}`);
        return this.hover({ timeout });
    }

    async hoverWithDelay(delay: number): Promise<void> {
        CSReporter.info(`Hovering with ${delay}ms delay on ${this.description}`);
        return this.hover({ delay });
    }

    async hoverWithTrial(): Promise<void> {
        CSReporter.info(`Trial hovering on ${this.description}`);
        return this.hover({ trial: true });
    }

    async hoverWithoutWaiting(): Promise<void> {
        CSReporter.info(`Hovering without waiting on ${this.description}`);
        return this.hover({ noWaitAfter: true });
    }

    // Individual modifier methods for hover
    async hoverWithAltKey(): Promise<void> {
        CSReporter.info(`Hovering with Alt key on ${this.description}`);
        return this.hover({ modifiers: ['Alt'] });
    }

    async hoverWithControlKey(): Promise<void> {
        CSReporter.info(`Hovering with Control key on ${this.description}`);
        return this.hover({ modifiers: ['Control'] });
    }

    async hoverWithMetaKey(): Promise<void> {
        CSReporter.info(`Hovering with Meta key on ${this.description}`);
        return this.hover({ modifiers: ['Meta'] });
    }

    async hoverWithShiftKey(): Promise<void> {
        CSReporter.info(`Hovering with Shift key on ${this.description}`);
        return this.hover({ modifiers: ['Shift'] });
    }

    // ============================================
    // 5. DRAG METHODS
    // ============================================

    async dragTo(target: Locator | CSWebElement, options?: DragToOptions): Promise<void> {
        return this.executeAction('Drag to', async () => {
            const source = await this.getLocator();
            const targetLocator = target instanceof CSWebElement 
                ? await target.getLocator() 
                : target;
            await source.dragTo(targetLocator, options);
        });
    }

    async dragToWithSourcePosition(x: number, y: number, target: Locator | CSWebElement): Promise<void> {
        CSReporter.info(`Dragging from position (${x}, ${y}) on ${this.description}`);
        return this.dragTo(target, { sourcePosition: { x, y } });
    }

    async dragToWithTargetPosition(x: number, y: number, target: Locator | CSWebElement): Promise<void> {
        CSReporter.info(`Dragging to position (${x}, ${y}) on target`);
        return this.dragTo(target, { targetPosition: { x, y } });
    }

    async dragToWithForce(target: Locator | CSWebElement): Promise<void> {
        CSReporter.info(`Force dragging ${this.description} to target`);
        return this.dragTo(target, { force: true });
    }

    async dragToWithTimeout(target: Locator | CSWebElement, timeout: number): Promise<void> {
        CSReporter.info(`Dragging with ${timeout}ms timeout to target`);
        return this.dragTo(target, { timeout });
    }

    async dragToWithTrial(target: Locator | CSWebElement): Promise<void> {
        CSReporter.info(`Trial dragging to target`);
        return this.dragTo(target, { trial: true });
    }

    async dragToWithoutWaiting(target: Locator | CSWebElement): Promise<void> {
        CSReporter.info(`Dragging without waiting to target`);
        return this.dragTo(target, { noWaitAfter: true });
    }

    // ============================================
    // 6. FOCUS & BLUR METHODS
    // ============================================

    async focus(options?: FocusOptions): Promise<void> {
        return this.executeAction('Focus', async () => {
            const locator = await this.getLocator();
            await locator.focus(options);
        });
    }

    async focusWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Focusing with ${timeout}ms timeout on ${this.description}`);
        return this.focus({ timeout });
    }

    async blur(options?: BlurOptions): Promise<void> {
        return this.executeAction('Blur', async () => {
            const locator = await this.getLocator();
            await locator.blur(options);
        });
    }

    async blurWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Blurring with ${timeout}ms timeout on ${this.description}`);
        return this.blur({ timeout });
    }

    // ============================================
    // 7. KEYBOARD METHODS
    // ============================================

    async press(key: string, options?: PressOptions): Promise<void> {
        return this.executeAction(`Press ${key}`, async () => {
            const locator = await this.getLocator();
            await locator.press(key, options);
        });
    }

    async pressWithDelay(key: string, delay: number): Promise<void> {
        CSReporter.info(`Pressing ${key} with ${delay}ms delay on ${this.description}`);
        return this.press(key, { delay });
    }

    async pressWithTimeout(key: string, timeout: number): Promise<void> {
        CSReporter.info(`Pressing ${key} with ${timeout}ms timeout on ${this.description}`);
        return this.press(key, { timeout });
    }

    async pressWithoutWaiting(key: string): Promise<void> {
        CSReporter.info(`Pressing ${key} without waiting on ${this.description}`);
        return this.press(key, { noWaitAfter: true });
    }

    async pressSequentially(text: string, options?: PressSequentiallyOptions): Promise<void> {
        this.noteTypedSecret(text);
        return this.executeAction(`Type sequentially "${text}"`, async () => {
            const locator = await this.getLocator();
            await locator.pressSequentially(text, options);
        });
    }

    async pressSequentiallyWithDelay(text: string, delay: number): Promise<void> {
        CSReporter.info(`Typing "${text}" with ${delay}ms delay between characters on ${this.description}`);
        return this.pressSequentially(text, { delay });
    }

    async pressSequentiallyWithTimeout(text: string, timeout: number): Promise<void> {
        CSReporter.info(`Typing "${text}" sequentially with ${timeout}ms timeout on ${this.description}`);
        return this.pressSequentially(text, { timeout });
    }

    async pressSequentiallyWithoutWaiting(text: string): Promise<void> {
        CSReporter.info(`Typing "${text}" sequentially without waiting on ${this.description}`);
        return this.pressSequentially(text, { noWaitAfter: true });
    }

    async type(text: string, options?: TypeOptions): Promise<void> {
        this.noteTypedSecret(text);
        return this.executeAction(`Type "${text}"`, async () => {
            const locator = await this.getLocator();

            // Clear before typing if configured
            if (this.config.getBoolean('ELEMENT_CLEAR_BEFORE_TYPE', true)) {
                try {
                    await locator.clear();
                    CSReporter.debug(`Cleared ${this.description} before typing`);
                } catch (error) {
                    CSReporter.debug(`Could not clear ${this.description} before typing: ${error}`);
                }
            }

            await locator.type(text, options);
        });
    }

    async typeWithDelay(text: string, delay: number): Promise<void> {
        CSReporter.info(`Typing "${text}" with ${delay}ms delay on ${this.description}`);
        return this.type(text, { delay });
    }

    async typeWithTimeout(text: string, timeout: number): Promise<void> {
        CSReporter.info(`Typing "${text}" with ${timeout}ms timeout on ${this.description}`);
        return this.type(text, { timeout });
    }

    async typeWithoutWaiting(text: string): Promise<void> {
        CSReporter.info(`Typing "${text}" without waiting on ${this.description}`);
        return this.type(text, { noWaitAfter: true });
    }

    // ============================================
    // 8. INPUT METHODS
    // ============================================

    async fill(value: string, options?: FillOptions): Promise<void> {
        this.noteTypedSecret(value);
        return this.executeAction(`Fill with "${value}"`, async () => {
            const locator = await this.getLocator();
            await locator.fill(value, this.withForce(options));
        });
    }

    async fillWithForce(value: string): Promise<void> {
        CSReporter.info(`Force filling "${value}" in ${this.description}`);
        return this.fill(value, { force: true });
    }

    async fillWithTimeout(value: string, timeout: number): Promise<void> {
        CSReporter.info(`Filling "${value}" with ${timeout}ms timeout in ${this.description}`);
        return this.fill(value, { timeout });
    }

    async fillWithoutWaiting(value: string): Promise<void> {
        CSReporter.info(`Filling "${value}" without waiting in ${this.description}`);
        return this.fill(value, { noWaitAfter: true });
    }

    async clear(options?: ClearOptions): Promise<void> {
        return this.executeAction('Clear', async () => {
            const locator = await this.getLocator();
            await locator.clear(this.withForce(options));
        });
    }

    async clearWithForce(): Promise<void> {
        CSReporter.info(`Force clearing ${this.description}`);
        return this.clear({ force: true });
    }

    async clearWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Clearing with ${timeout}ms timeout ${this.description}`);
        return this.clear({ timeout });
    }

    async clearWithoutWaiting(): Promise<void> {
        CSReporter.info(`Clearing without waiting on ${this.description}`);
        return this.clear({ noWaitAfter: true });
    }

    // ============================================
    // 9. SELECT METHODS
    // ============================================

    async selectOption(values: string | string[] | { value?: string; label?: string; index?: number } | Array<{ value?: string; label?: string; index?: number }>, options?: SelectOptionOptions): Promise<string[]> {
        return this.executeAction(`Select option(s)`, async () => {
            const locator = await this.getLocator();
            return await locator.selectOption(values, this.withForce(options));
        });
    }

    async selectOptionByValue(value: string | string[]): Promise<string[]> {
        CSReporter.info(`Selecting option by value "${value}" in ${this.description}`);
        return this.selectOption(value);
    }

    async selectOptionByLabel(label: string | string[]): Promise<string[]> {
        CSReporter.info(`Selecting option by label "${label}" in ${this.description}`);
        const labels = Array.isArray(label) ? label : [label];
        return this.selectOption(labels.map(l => ({ label: l })));
    }

    async selectOptionByIndex(index: number | number[]): Promise<string[]> {
        CSReporter.info(`Selecting option by index ${index} in ${this.description}`);
        const indices = Array.isArray(index) ? index : [index];
        return this.selectOption(indices.map(i => ({ index: i })));
    }

    async selectOptionWithForce(values: string | string[]): Promise<string[]> {
        CSReporter.info(`Force selecting option(s) in ${this.description}`);
        return this.selectOption(values, { force: true });
    }

    async selectOptionWithTimeout(values: string | string[], timeout: number): Promise<string[]> {
        CSReporter.info(`Selecting option(s) with ${timeout}ms timeout in ${this.description}`);
        return this.selectOption(values, { timeout });
    }

    async selectOptionWithoutWaiting(values: string | string[]): Promise<string[]> {
        CSReporter.info(`Selecting option(s) without waiting in ${this.description}`);
        return this.selectOption(values, { noWaitAfter: true });
    }

    /**
     * Read the visible text of every <option> child of this <select>.
     * Convenience over `subLocator('option').allTextContents()`.
     */
    async getOptionTexts(): Promise<string[]> {
        return this.executeAction('Get option texts', async () => {
            const locator = await this.getLocator();
            const optionLocator = locator.locator('option');
            const texts = await optionLocator.allTextContents();
            return texts.map((t: string) => t.trim());
        });
    }

    /**
     * Read the `value` attribute of every <option> child of this
     * <select>. Useful when the visible text differs from the form
     * value.
     */
    async getOptionValues(): Promise<string[]> {
        return this.executeAction('Get option values', async () => {
            const locator = await this.getLocator();
            const optionLocator = locator.locator('option');
            const count = await optionLocator.count();
            const values: string[] = [];
            for (let i = 0; i < count; i++) {
                const v = await optionLocator.nth(i).getAttribute('value');
                values.push((v || '').trim());
            }
            return values;
        });
    }

    /**
     * Count the <option> children of this <select>.
     */
    async getOptionCount(): Promise<number> {
        return this.executeAction('Get option count', async () => {
            const locator = await this.getLocator();
            return await locator.locator('option').count();
        });
    }

    /**
     * Read the visible text of the currently-selected <option>.
     * Returns the text of the first option that has the `selected`
     * attribute, or the first option in the list if none has it
     * (matching browser default behaviour for native <select>).
     * For multi-select dropdowns use `getSelectedOptionTexts()`.
     */
    async getSelectedOptionText(): Promise<string> {
        return this.executeAction('Get selected option text', async () => {
            const locator = await this.getLocator();
            const selected = locator.locator('option:checked');
            const count = await selected.count();
            if (count === 0) {
                return '';
            }
            return ((await selected.first().textContent()) || '').trim();
        });
    }

    /**
     * Read the visible text of every currently-selected <option>.
     * Returns an empty array if nothing is selected. Use this for
     * multi-select dropdowns; for single-select use
     * `getSelectedOptionText()`.
     */
    async getSelectedOptionTexts(): Promise<string[]> {
        return this.executeAction('Get selected option texts', async () => {
            const locator = await this.getLocator();
            const selected = locator.locator('option:checked');
            const texts = await selected.allTextContents();
            return texts.map((t: string) => t.trim());
        });
    }

    /**
     * Returns true if this <select> has the `multiple` attribute set,
     * meaning it allows multi-selection.
     */
    async isMultiSelect(): Promise<boolean> {
        return this.executeAction('Check multi-select', async () => {
            const locator = await this.getLocator();
            const multipleAttr = await locator.getAttribute('multiple');
            return multipleAttr !== null;
        });
    }

    async selectText(options?: SelectTextOptions): Promise<void> {
        return this.executeAction('Select text', async () => {
            const locator = await this.getLocator();
            await locator.selectText(options);
        });
    }

    async selectTextWithForce(): Promise<void> {
        CSReporter.info(`Force selecting text in ${this.description}`);
        return this.selectText({ force: true });
    }

    async selectTextWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Selecting text with ${timeout}ms timeout in ${this.description}`);
        return this.selectText({ timeout });
    }

    // ============================================
    // 10. FILE UPLOAD METHODS
    // ============================================

    async setInputFiles(files: string | string[] | { name: string; mimeType: string; buffer: Buffer } | Array<{ name: string; mimeType: string; buffer: Buffer }>, options?: SetInputFilesOptions): Promise<void> {
        return this.executeAction('Set input files', async () => {
            const locator = await this.getLocator();
            await locator.setInputFiles(files, options);
            // v1.43.4 — record uploaded files against the current step so the
            // HTML report can list them in the per-step "Files" tab.
            try {
                trackStepUploads(files);
            } catch (_e) {
                // Tracking must never break the upload.
            }
        });
    }

    async uploadFile(filePath: string): Promise<void> {
        CSReporter.info(`Uploading file "${filePath}" to ${this.description}`);
        return this.setInputFiles(filePath);
    }

    async uploadFiles(filePaths: string[]): Promise<void> {
        CSReporter.info(`Uploading ${filePaths.length} files to ${this.description}`);
        return this.setInputFiles(filePaths);
    }

    async clearFiles(): Promise<void> {
        CSReporter.info(`Clearing files from ${this.description}`);
        return this.setInputFiles([]);
    }

    async uploadFileWithTimeout(filePath: string, timeout: number): Promise<void> {
        CSReporter.info(`Uploading file "${filePath}" with ${timeout}ms timeout to ${this.description}`);
        return this.setInputFiles(filePath, { timeout });
    }

    async uploadFileWithoutWaiting(filePath: string): Promise<void> {
        CSReporter.info(`Uploading file "${filePath}" without waiting to ${this.description}`);
        return this.setInputFiles(filePath, { noWaitAfter: true });
    }

    async uploadFilesWithTimeout(filePaths: string[], timeout: number): Promise<void> {
        CSReporter.info(`Uploading ${filePaths.length} files with ${timeout}ms timeout to ${this.description}`);
        return this.setInputFiles(filePaths, { timeout });
    }

    async uploadFilesWithoutWaiting(filePaths: string[]): Promise<void> {
        CSReporter.info(`Uploading ${filePaths.length} files without waiting to ${this.description}`);
        return this.setInputFiles(filePaths, { noWaitAfter: true });
    }

    // ============================================
    // 11. CHECKBOX & RADIO METHODS
    // ============================================

    async check(options?: CheckOptions): Promise<void> {
        return this.executeAction('Check', async () => {
            const locator = await this.getLocator();
            await locator.check(this.withForce(options));
        });
    }

    async checkWithForce(): Promise<void> {
        CSReporter.info(`Force checking ${this.description}`);
        return this.check({ force: true });
    }

    async checkWithPosition(x: number, y: number): Promise<void> {
        CSReporter.info(`Checking at position (${x}, ${y}) on ${this.description}`);
        return this.check({ position: { x, y } });
    }

    async checkWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Checking with ${timeout}ms timeout on ${this.description}`);
        return this.check({ timeout });
    }

    async checkWithTrial(): Promise<void> {
        CSReporter.info(`Trial checking on ${this.description}`);
        return this.check({ trial: true });
    }

    async checkWithoutWaiting(): Promise<void> {
        CSReporter.info(`Checking without waiting on ${this.description}`);
        return this.check({ noWaitAfter: true });
    }

    async uncheck(options?: UncheckOptions): Promise<void> {
        return this.executeAction('Uncheck', async () => {
            const locator = await this.getLocator();
            await locator.uncheck(this.withForce(options));
        });
    }

    async uncheckWithForce(): Promise<void> {
        CSReporter.info(`Force unchecking ${this.description}`);
        return this.uncheck({ force: true });
    }

    async uncheckWithPosition(x: number, y: number): Promise<void> {
        CSReporter.info(`Unchecking at position (${x}, ${y}) on ${this.description}`);
        return this.uncheck({ position: { x, y } });
    }

    async uncheckWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Unchecking with ${timeout}ms timeout on ${this.description}`);
        return this.uncheck({ timeout });
    }

    async uncheckWithTrial(): Promise<void> {
        CSReporter.info(`Trial unchecking on ${this.description}`);
        return this.uncheck({ trial: true });
    }

    async uncheckWithoutWaiting(): Promise<void> {
        CSReporter.info(`Unchecking without waiting on ${this.description}`);
        return this.uncheck({ noWaitAfter: true });
    }

    async setChecked(checked: boolean, options?: SetCheckedOptions): Promise<void> {
        return this.executeAction(`Set checked to ${checked}`, async () => {
            const locator = await this.getLocator();
            await locator.setChecked(checked, this.withForce(options));
        });
    }

    async setCheckedWithForce(checked: boolean): Promise<void> {
        CSReporter.info(`Force setting checked to ${checked} on ${this.description}`);
        return this.setChecked(checked, { force: true });
    }

    async setCheckedWithPosition(checked: boolean, x: number, y: number): Promise<void> {
        CSReporter.info(`Setting checked to ${checked} at position (${x}, ${y}) on ${this.description}`);
        return this.setChecked(checked, { position: { x, y } });
    }

    async setCheckedWithTimeout(checked: boolean, timeout: number): Promise<void> {
        CSReporter.info(`Setting checked to ${checked} with ${timeout}ms timeout on ${this.description}`);
        return this.setChecked(checked, { timeout });
    }

    async setCheckedWithTrial(checked: boolean): Promise<void> {
        CSReporter.info(`Trial setting checked to ${checked} on ${this.description}`);
        return this.setChecked(checked, { trial: true });
    }

    async setCheckedWithoutWaiting(checked: boolean): Promise<void> {
        CSReporter.info(`Setting checked to ${checked} without waiting on ${this.description}`);
        return this.setChecked(checked, { noWaitAfter: true });
    }

    // ============================================
    // 12. CONTENT RETRIEVAL METHODS
    // ============================================

    async textContent(options?: TextContentOptions): Promise<string | null> {
        return this.executeAction('Get text content', async () => {
            const locator = await this.getLocator();
            return await locator.textContent(options);
        });
    }

    async textContentWithTimeout(timeout: number): Promise<string | null> {
        CSReporter.info(`Getting text content with ${timeout}ms timeout from ${this.description}`);
        return this.textContent({ timeout });
    }

    async innerText(options?: InnerTextOptions): Promise<string> {
        return this.executeAction('Get inner text', async () => {
            const locator = await this.getLocator();
            return await locator.innerText(options);
        });
    }

    async innerTextWithTimeout(timeout: number): Promise<string> {
        CSReporter.info(`Getting inner text with ${timeout}ms timeout from ${this.description}`);
        return this.innerText({ timeout });
    }

    async innerHTML(options?: InnerHTMLOptions): Promise<string> {
        return this.executeAction('Get inner HTML', async () => {
            const locator = await this.getLocator();
            return await locator.innerHTML(options);
        });
    }

    async innerHTMLWithTimeout(timeout: number): Promise<string> {
        CSReporter.info(`Getting inner HTML with ${timeout}ms timeout from ${this.description}`);
        return this.innerHTML({ timeout });
    }

    async getAttribute(name: string, options?: GetAttributeOptions): Promise<string | null> {
        return this.executeAction(`Get attribute "${name}"`, async () => {
            const locator = await this.getLocator();
            return await locator.getAttribute(name, options);
        });
    }

    async getAttributeWithTimeout(name: string, timeout: number): Promise<string | null> {
        CSReporter.info(`Getting attribute "${name}" with ${timeout}ms timeout from ${this.description}`);
        return this.getAttribute(name, { timeout });
    }

    async inputValue(options?: InputValueOptions): Promise<string> {
        return this.executeAction('Get input value', async () => {
            const locator = await this.getLocator();
            return await locator.inputValue(options);
        });
    }

    async inputValueWithTimeout(timeout: number): Promise<string> {
        CSReporter.info(`Getting input value with ${timeout}ms timeout from ${this.description}`);
        return this.inputValue({ timeout });
    }

    async allTextContents(): Promise<string[]> {
        return this.executeAction('Get all text contents', async () => {
            const locator = await this.getLocator();
            return await locator.allTextContents();
        });
    }

    async allInnerTexts(): Promise<string[]> {
        return this.executeAction('Get all inner texts', async () => {
            const locator = await this.getLocator();
            return await locator.allInnerTexts();
        });
    }

    // ============================================
    // 13. STATE CHECK METHODS
    // ============================================

    /**
     * Check if element is checked (for checkboxes/radio buttons)
     * Returns false if element is not found (does not throw error)
     */
    async isChecked(options?: IsCheckedOptions): Promise<boolean> {
        try {
            const locator = await this.getLocator('now');
            return await locator.isChecked(options);
        } catch {
            return false;
        }
    }

    /**
     * Check if element is checked with timeout
     * Returns false if element is not found (does not throw error)
     */
    async isCheckedWithTimeout(timeout: number): Promise<boolean> {
        return this.isChecked({ timeout });
    }

    /**
     * Check if element is disabled
     * Returns false if element is not found (does not throw error)
     */
    async isDisabled(options?: IsDisabledOptions): Promise<boolean> {
        try {
            const locator = await this.getLocator('now');
            return await locator.isDisabled(options);
        } catch {
            return false;
        }
    }

    /**
     * Check if element is disabled with timeout
     * Returns false if element is not found (does not throw error)
     */
    async isDisabledWithTimeout(timeout: number): Promise<boolean> {
        return this.isDisabled({ timeout });
    }

    /**
     * Check if element is editable
     * Returns false if element is not found (does not throw error)
     */
    async isEditable(options?: IsEditableOptions): Promise<boolean> {
        try {
            const locator = await this.getLocator('now');
            return await locator.isEditable(options);
        } catch {
            return false;
        }
    }

    /**
     * Check if element is editable with timeout
     * Returns false if element is not found (does not throw error)
     */
    async isEditableWithTimeout(timeout: number): Promise<boolean> {
        return this.isEditable({ timeout });
    }

    /**
     * Check if element is enabled
     * Returns false if element is not found (does not throw error)
     */
    async isEnabled(options?: IsEnabledOptions): Promise<boolean> {
        try {
            const locator = await this.getLocator('now');
            return await locator.isEnabled(options);
        } catch {
            return false;
        }
    }

    /**
     * Check if element is enabled with timeout
     * Returns false if element is not found (does not throw error)
     */
    async isEnabledWithTimeout(timeout: number): Promise<boolean> {
        return this.isEnabled({ timeout });
    }

    /**
     * Check if element is hidden
     * Returns true if element is not found (element not found = hidden)
     */
    async isHidden(options?: IsHiddenOptions): Promise<boolean> {
        try {
            const locator = await this.getLocator('now');
            return await locator.isHidden(options);
        } catch {
            // Element not found = hidden (return true)
            return true;
        }
    }

    /**
     * Check if element is hidden with timeout
     * Returns true if element is not found (element not found = hidden)
     */
    async isHiddenWithTimeout(timeout: number): Promise<boolean> {
        return this.isHidden({ timeout });
    }

    /**
     * Check if element is visible
     * Returns false if element is not found (does not throw error)
     */
    async isVisible(options?: IsVisibleOptions): Promise<boolean> {
        try {
            const locator = await this.getLocator('now');
            return await locator.isVisible(options);
        } catch {
            return false;
        }
    }

    /**
     * Check if element is visible with timeout
     * Returns false if element is not found (does not throw error)
     */
    async isVisibleWithTimeout(timeout: number): Promise<boolean> {
        return this.isVisible({ timeout });
    }

    /**
     * Check if element is present in the DOM (exists)
     * Returns true if element exists, false otherwise (does not throw error)
     */
    async isPresent(): Promise<boolean> {
        try {
            const locator = await this.getLocator('now');
            const count = await locator.count();
            const result = count > 0;
            CSReporter.debug(`isPresent on ${this.description}: ${result}`);
            return result;
        } catch (error: any) {
            CSReporter.debug(`isPresent returned false for ${this.description}: ${error.message}`);
            return false;
        }
    }

    /**
     * Check if element is present in the DOM with timeout
     * Returns true if element exists, false otherwise (does not throw error)
     */
    async isPresentWithTimeout(timeout: number): Promise<boolean> {
        CSReporter.info(`Checking if present with ${timeout}ms timeout on ${this.description}`);
        try {
            const locator = await this.getLocator('now');
            await locator.waitFor({ state: 'attached', timeout });
            return true;
        } catch (error: any) {
            CSReporter.debug(`isPresentWithTimeout returned false for ${this.description}: ${error.message}`);
            return false;
        }
    }

    // ============================================
    // 14. WAIT METHODS
    // ============================================

    async waitFor(options?: WaitForOptions): Promise<void> {
        return this.executeAction(`Wait for ${options?.state || 'attached'}`, async () => {
            const locator = await this.getLocator();
            await locator.waitFor(options);
        });
    }

    async waitForAttached(timeout?: number): Promise<void> {
        const effectiveTimeout = timeout || this.actionTimeout;
        CSReporter.info(`Waiting for ${this.description} to be attached (timeout: ${effectiveTimeout}ms)`);
        // Use pre-existing locator if available (fromLocator bridge), otherwise build from strategies
        const locator = this.options.locator || (() => {
            const strategies = this.buildLocatorStrategies();
            return this.createLocatorFromStrategy(strategies[0]);
        })();
        try {
            await locator.waitFor({ state: 'attached', timeout: effectiveTimeout });
            CSReporter.pass(`${this.description} is attached to DOM`);
        } catch (error) {
            CSReporter.fail(`${this.description} did not attach to DOM within ${effectiveTimeout}ms`);
            throw new Error(`Wait for attached failed: ${this.description} did not appear in DOM after ${effectiveTimeout}ms`);
        }
    }

    async waitForDetached(timeout?: number): Promise<void> {
        const effectiveTimeout = timeout || this.actionTimeout;
        CSReporter.info(`Waiting for ${this.description} to be detached (timeout: ${effectiveTimeout}ms)`);
        // Use pre-existing locator if available (fromLocator bridge), otherwise build from strategies
        const locator = this.options.locator || (() => {
            const strategies = this.buildLocatorStrategies();
            return this.createLocatorFromStrategy(strategies[0]);
        })();
        try {
            await locator.waitFor({ state: 'detached', timeout: effectiveTimeout });
            CSReporter.pass(`${this.description} is detached from DOM`);
        } catch (error) {
            CSReporter.fail(`${this.description} did not detach from DOM within ${effectiveTimeout}ms`);
            throw new Error(`Wait for detached failed: ${this.description} is still present in DOM after ${effectiveTimeout}ms`);
        }
    }

    async waitForVisible(timeout?: number): Promise<void> {
        const effectiveTimeout = timeout || this.actionTimeout;
        CSReporter.info(`Waiting for ${this.description} to be visible (timeout: ${effectiveTimeout}ms)`);
        // Use pre-existing locator if available (fromLocator bridge), otherwise build from strategies
        const locator = this.options.locator || (() => {
            const strategies = this.buildLocatorStrategies();
            return this.createLocatorFromStrategy(strategies[0]);
        })();
        try {
            await locator.waitFor({ state: 'visible', timeout: effectiveTimeout });
            CSReporter.pass(`${this.description} is visible`);
        } catch (error) {
            CSReporter.fail(`${this.description} did not become visible within ${effectiveTimeout}ms`);
            throw new Error(`Wait for visible failed: ${this.description} did not become visible after ${effectiveTimeout}ms`);
        }
    }

    async waitForHidden(timeout?: number): Promise<void> {
        const effectiveTimeout = timeout || this.actionTimeout;
        CSReporter.info(`Waiting for ${this.description} to be hidden (timeout: ${effectiveTimeout}ms)`);
        // Use pre-existing locator if available (fromLocator bridge), otherwise build from strategies
        const locator = this.options.locator || (() => {
            const strategies = this.buildLocatorStrategies();
            return this.createLocatorFromStrategy(strategies[0]);
        })();
        try {
            await locator.waitFor({ state: 'hidden', timeout: effectiveTimeout });
            CSReporter.pass(`${this.description} is hidden`);
        } catch (error) {
            CSReporter.fail(`${this.description} did not become hidden within ${effectiveTimeout}ms`);
            throw new Error(`Wait for hidden failed: ${this.description} is still visible after ${effectiveTimeout}ms`);
        }
    }

    // ============================================
    // 15. EVALUATION METHODS
    // ============================================

    async evaluate<R, Arg>(pageFunction: (element: Element, arg: Arg) => R | Promise<R>, arg: Arg, options?: EvaluateOptions): Promise<R>;
    async evaluate<R>(pageFunction: (element: Element) => R | Promise<R>, arg?: any, options?: EvaluateOptions): Promise<R>;
    async evaluate<R>(pageFunction: any, arg?: any, options?: EvaluateOptions): Promise<R> {
        return this.executeAction('Evaluate', async () => {
            const locator = await this.getLocator();
            return await locator.evaluate(pageFunction, arg, options);
        });
    }

    async evaluateAll<R, Arg>(pageFunction: (elements: Element[], arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
    async evaluateAll<R>(pageFunction: (elements: Element[]) => R | Promise<R>, arg?: any): Promise<R>;
    async evaluateAll<R>(pageFunction: any, arg?: any): Promise<R> {
        return this.executeAction('Evaluate all', async () => {
            const locator = await this.getLocator();
            return await locator.evaluateAll(pageFunction, arg);
        });
    }

    async evaluateHandle<R, Arg>(pageFunction: (element: Element, arg: Arg) => R | Promise<R>, arg: Arg, options?: EvaluateHandleOptions): Promise<JSHandle>;
    async evaluateHandle<R>(pageFunction: (element: Element) => R | Promise<R>, arg?: any, options?: EvaluateHandleOptions): Promise<JSHandle>;
    async evaluateHandle<R>(pageFunction: any, arg?: any, options?: EvaluateHandleOptions): Promise<JSHandle> {
        return this.executeAction('Evaluate handle', async () => {
            const locator = await this.getLocator();
            return await locator.evaluateHandle(pageFunction, arg);
        });
    }

    // ============================================
    // 16. LOCATION METHODS
    // ============================================

    async boundingBox(options?: BoundingBoxOptions): Promise<{ x: number; y: number; width: number; height: number } | null> {
        return this.executeAction('Get bounding box', async () => {
            const locator = await this.getLocator();
            return await locator.boundingBox(options);
        });
    }

    async boundingBoxWithTimeout(timeout: number): Promise<{ x: number; y: number; width: number; height: number } | null> {
        CSReporter.info(`Getting bounding box with ${timeout}ms timeout from ${this.description}`);
        return this.boundingBox({ timeout });
    }

    async screenshot(options?: ScreenshotOptions): Promise<Buffer> {
        return this.executeAction('Take screenshot', async () => {
            const locator = await this.getLocator();
            return await locator.screenshot(options);
        });
    }

    async screenshotToFile(path: string, options?: Omit<ScreenshotOptions, 'path'>): Promise<Buffer> {
        CSReporter.info(`Taking screenshot to file "${path}" of ${this.description}`);
        return this.screenshot({ ...options, path });
    }

    async screenshotFullPage(): Promise<Buffer> {
        CSReporter.info(`Taking full page screenshot of ${this.description}`);
        return this.screenshot({ fullPage: true });
    }

    // Individual animation methods
    async screenshotWithAnimationsDisabled(): Promise<Buffer> {
        CSReporter.info(`Taking screenshot with animations disabled of ${this.description}`);
        return this.screenshot({ animations: 'disabled' });
    }

    async screenshotWithAnimationsAllowed(): Promise<Buffer> {
        CSReporter.info(`Taking screenshot with animations allowed of ${this.description}`);
        return this.screenshot({ animations: 'allow' });
    }

    // Individual caret methods
    async screenshotWithCaretHidden(): Promise<Buffer> {
        CSReporter.info(`Taking screenshot with caret hidden of ${this.description}`);
        return this.screenshot({ caret: 'hide' });
    }

    async screenshotWithCaretInitial(): Promise<Buffer> {
        CSReporter.info(`Taking screenshot with initial caret of ${this.description}`);
        return this.screenshot({ caret: 'initial' });
    }

    // Individual type methods
    async screenshotAsPng(): Promise<Buffer> {
        CSReporter.info(`Taking PNG screenshot of ${this.description}`);
        return this.screenshot({ type: 'png' });
    }

    async screenshotAsJpeg(quality?: number): Promise<Buffer> {
        CSReporter.info(`Taking JPEG screenshot of ${this.description}`);
        return this.screenshot({ type: 'jpeg', quality });
    }

    // Individual scale methods
    async screenshotWithCssScale(): Promise<Buffer> {
        CSReporter.info(`Taking CSS-scaled screenshot of ${this.description}`);
        return this.screenshot({ scale: 'css' });
    }

    async screenshotWithDeviceScale(): Promise<Buffer> {
        CSReporter.info(`Taking device-scaled screenshot of ${this.description}`);
        return this.screenshot({ scale: 'device' });
    }

    // Other screenshot methods
    async screenshotWithTimeout(timeout: number): Promise<Buffer> {
        CSReporter.info(`Taking screenshot with ${timeout}ms timeout of ${this.description}`);
        return this.screenshot({ timeout });
    }

    async screenshotWithMask(masks: Locator[]): Promise<Buffer> {
        CSReporter.info(`Taking screenshot with ${masks.length} masks of ${this.description}`);
        return this.screenshot({ mask: masks });
    }

    async screenshotWithOmitBackground(): Promise<Buffer> {
        CSReporter.info(`Taking screenshot with transparent background of ${this.description}`);
        return this.screenshot({ omitBackground: true });
    }

    async screenshotWithClip(x: number, y: number, width: number, height: number): Promise<Buffer> {
        CSReporter.info(`Taking clipped screenshot at (${x}, ${y}) ${width}x${height} of ${this.description}`);
        return this.screenshot({ clip: { x, y, width, height } });
    }

    async scrollIntoViewIfNeeded(options?: ScrollIntoViewOptions): Promise<void> {
        return this.executeAction('Scroll into view', async () => {
            const locator = await this.getLocator();
            await locator.scrollIntoViewIfNeeded(options);
        });
    }

    async scrollIntoViewWithTimeout(timeout: number): Promise<void> {
        CSReporter.info(`Scrolling into view with ${timeout}ms timeout for ${this.description}`);
        return this.scrollIntoViewIfNeeded({ timeout });
    }

    // ============================================
    // 17. ELEMENT QUERY METHODS
    // ============================================

    async count(): Promise<number> {
        return this.executeAction('Get count', async () => {
            const locator = await this.getLocator();
            return await locator.count();
        });
    }

    async all(): Promise<Locator[]> {
        return this.executeAction('Get all locators', async () => {
            const locator = await this.getLocator();
            return await locator.all();
        });
    }

    first(): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} (first)` };
        const element = new CSWebElement(newOptions);
        element.locator = this.page.locator(this.buildSelector()).first();
        return element;
    }

    last(): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} (last)` };
        const element = new CSWebElement(newOptions);
        element.locator = this.page.locator(this.buildSelector()).last();
        return element;
    }

    nth(index: number): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} (${index})` };
        const element = new CSWebElement(newOptions);
        element.locator = this.page.locator(this.buildSelector()).nth(index);
        return element;
    }

    filter(options: FilterOptions): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} (filtered)` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.filter(options);
        };
        return element;
    }

    subLocator(selectorOrLocator: string | Locator, options?: LocatorOptions): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} > locator` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.locator(selectorOrLocator, options);
        };
        return element;
    }

    // ============================================
    // 18. LOGICAL OPERATORS
    // ============================================

    and(locator: Locator): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} AND locator` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.and(locator);
        };
        return element;
    }

    or(locator: Locator): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} OR locator` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.or(locator);
        };
        return element;
    }

    // ============================================
    // 19. LOCATOR CREATION METHODS
    // ============================================

    getByAltText(text: string | RegExp, options?: GetByAltTextOptions): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} by alt text "${text}"` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.getByAltText(text, options);
        };
        return element;
    }

    getByLabel(text: string | RegExp, options?: GetByLabelOptions): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} by label "${text}"` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.getByLabel(text, options);
        };
        return element;
    }

    getByPlaceholder(text: string | RegExp, options?: GetByPlaceholderOptions): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} by placeholder "${text}"` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.getByPlaceholder(text, options);
        };
        return element;
    }

    getByRole(role: any, options?: GetByRoleOptions): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} by role "${role}"` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.getByRole(role, options);
        };
        return element;
    }

    getByTestId(testId: string | RegExp): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} by test id "${testId}"` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.getByTestId(testId);
        };
        return element;
    }

    getByText(text: string | RegExp, options?: GetByTextOptions): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} by text "${text}"` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.getByText(text, options);
        };
        return element;
    }

    getByTitle(text: string | RegExp, options?: GetByTitleOptions): CSWebElement {
        const newOptions = { ...this.options, description: `${this.description} by title "${text}"` };
        const element = new CSWebElement(newOptions);
        element.getLocator = async () => {
            const baseLocator = await this.getLocator();
            return baseLocator.getByTitle(text, options);
        };
        return element;
    }

    // ============================================
    // 20. FRAME METHODS
    // ============================================

    frameLocator(selector: string): FrameLocator {
        return this.page.frameLocator(selector);
    }

    async contentFrame(): Promise<FrameLocator | null> {
        return this.executeAction('Get content frame', async () => {
            const locator = await this.getLocator();
            return await locator.contentFrame();
        });
    }

    // ============================================
    // 21. OTHER METHODS
    // ============================================

    getPage(): Page {
        return this.page;
    }

    async highlight(): Promise<void> {
        return this.executeAction('Highlight', async () => {
            const locator = await this.getLocator();
            await locator.highlight();
        });
    }

    async dispatchEvent(type: string, eventInit?: any, options?: DispatchEventOptions): Promise<void> {
        return this.executeAction(`Dispatch event "${type}"`, async () => {
            const locator = await this.getLocator();
            await locator.dispatchEvent(type, eventInit, options);
        });
    }

    async dispatchEventWithTimeout(type: string, eventInit: any, timeout: number): Promise<void> {
        CSReporter.info(`Dispatching event "${type}" with ${timeout}ms timeout on ${this.description}`);
        return this.dispatchEvent(type, eventInit, { timeout });
    }

    // ============================================
    // HELPER METHODS
    // ============================================

    private buildSelector(): string {
        if (this.options.css) return this.options.css;
        if (this.options.id) return `#${this.options.id}`;
        if (this.options.xpath) return `xpath=${this.options.xpath}`;
        if (this.options.name) return `[name="${this.options.name}"]`;
        return '*';
    }

    /**
     * Get performance metrics for all actions
     */
    getPerformanceMetrics(): Map<string, { avg: number; min: number; max: number; count: number }> {
        const metrics = new Map();
        
        for (const [action, durations] of this.performanceMetrics) {
            if (durations.length > 0) {
                const sum = durations.reduce((a, b) => a + b, 0);
                metrics.set(action, {
                    avg: sum / durations.length,
                    min: Math.min(...durations),
                    max: Math.max(...durations),
                    count: durations.length
                });
            }
        }
        
        return metrics;
    }

    /**
     * Clear performance metrics
     */
    clearPerformanceMetrics(): void {
        this.performanceMetrics.clear();
        CSReporter.debug(`Performance metrics cleared for ${this.description}`);
    }

    // ============================================
    // LOCATOR INFORMATION METHODS (Playwright 1.57+)
    // ============================================

    /**
     * Get the element's description (user-defined description)
     * @returns The description string for this element
     */
    getElementDescription(): string {
        return this.description;
    }

    /**
     * Get the Playwright locator's internal description
     * Uses Playwright 1.57+ locator.description() API
     * @returns The Playwright locator description string or null if not available
     * @since Playwright 1.57
     */
    async getLocatorDescription(): Promise<string | null> {
        try {
            const locator = await this.getLocator();
            // Check if description() method exists (Playwright 1.57+)
            if (typeof (locator as any).description === 'function') {
                return await (locator as any).description();
            }
            // Fallback for older Playwright versions
            return this.description;
        } catch (error) {
            CSReporter.debug(`Failed to get locator description: ${error}`);
            return this.description;
        }
    }

    /**
     * Get comprehensive locator information for debugging and healing
     * Combines user description with Playwright's internal locator description
     * @since Playwright 1.57
     */
    async getLocatorInfo(): Promise<{
        userDescription: string;
        locatorDescription: string | null;
        selectorType: string;
        selectorValue: string;
    }> {
        const locatorDesc = await this.getLocatorDescription();
        const strategies = this.buildLocatorStrategies();
        const primaryStrategy = strategies[0];

        return {
            userDescription: this.description,
            locatorDescription: locatorDesc,
            selectorType: primaryStrategy?.type || 'unknown',
            selectorValue: primaryStrategy?.value || 'unknown'
        };
    }
}

/**
 * CSElementFactory - Factory class for creating CSWebElement instances dynamically
 * Provides static helper methods for creating elements without decorators
 */
export class CSElementFactory {
    private elements: CSWebElement[];
    private options: ElementOptions;
    private page: Page;
    
    constructor(options: ElementOptions, page?: Page) {
        this.options = options;
        this.elements = [];
        // Lazy load CSBrowserManager when needed
        if (!page) {
            if (!CSBrowserManager) {
                CSBrowserManager = require('../browser/CSBrowserManager').CSBrowserManager;
            }
            this.page = CSBrowserManager.getInstance().getPage();
        } else {
            this.page = page;
        }
    }
    
    async getAll(): Promise<CSWebElement[]> {
        const baseElement = new CSWebElement(this.options, this.page);
        const locators = await baseElement.all();
        
        this.elements = locators.map((locator, index) => {
            const element = new CSWebElement({
                ...this.options,
                description: `${this.options.description} [${index}]`
            }, this.page);
            // Set the specific locator for this element using private property access
            // Must also set locatorPageRef so getLocator() recognizes the cached locator
            // and doesn't rebuild from options (which would cause strict mode violation)
            (element as any).locator = locator;
            (element as any).locatorPageRef = this.page;
            return element;
        });
        
        CSReporter.info(`Found ${this.elements.length} elements for ${this.options.description}`);
        return this.elements;
    }
    
    async count(): Promise<number> {
        const baseElement = new CSWebElement(this.options, this.page);
        const count = await baseElement.count();
        CSReporter.info(`Count of ${this.options.description}: ${count}`);
        return count;
    }
    
    async clickAll(): Promise<void> {
        const elements = await this.getAll();
        CSReporter.info(`Clicking all ${elements.length} elements of ${this.options.description}`);
        for (const element of elements) {
            await element.click();
        }
    }
    
    async fillAll(value: string): Promise<void> {
        const elements = await this.getAll();
        CSReporter.info(`Filling all ${elements.length} elements of ${this.options.description} with "${value}"`);
        for (const element of elements) {
            await element.fill(value);
        }
    }
    
    async getTexts(): Promise<string[]> {
        const elements = await this.getAll();
        CSReporter.info(`Getting texts from all ${elements.length} elements of ${this.options.description}`);
        const texts: string[] = [];
        for (const element of elements) {
            const text = await element.textContent();
            texts.push(text || '');
        }
        return texts;
    }
    
    async getValues(): Promise<string[]> {
        const elements = await this.getAll();
        CSReporter.info(`Getting values from all ${elements.length} elements of ${this.options.description}`);
        const values: string[] = [];
        for (const element of elements) {
            const value = await element.inputValue();
            values.push(value);
        }
        return values;
    }
    
    async checkAll(): Promise<void> {
        const elements = await this.getAll();
        CSReporter.info(`Checking all ${elements.length} elements of ${this.options.description}`);
        for (const element of elements) {
            await element.check();
        }
    }
    
    async uncheckAll(): Promise<void> {
        const elements = await this.getAll();
        CSReporter.info(`Unchecking all ${elements.length} elements of ${this.options.description}`);
        for (const element of elements) {
            await element.uncheck();
        }
    }

    // ============================================
    // DYNAMIC ELEMENT CREATION METHODS
    // ============================================
    //
    // Each `createBy*` method has TWO overloads:
    //   1. Legacy positional form: (selector, description?, page?) — preserved
    //      for backward compatibility.
    //   2. Options-bag form: (selector, options) — the new path forward.
    //      The options bag carries `description`, `page`, `frame`,
    //      `alternativeLocators`, `timeout`, `selfHeal`, `retryCount` and
    //      gives users (and the new CSBasePage instance helpers) a single
    //      uniform place to forward all element configuration.
    //
    // The runtime implementation discriminates by inspecting whether the
    // second argument is an object — keeping a single body per factory.
    //
    // CRITICAL: `frame: opts.frame` MUST be set on every constructed
    // CSWebElement so frame context propagates through the factory.

    /**
     * Common options-bag shape accepted by every factory method.
     */
    public static readonly _factoryOptionKeys = [
        'description', 'page', 'frame', 'alternativeLocators',
        'timeout', 'selfHeal', 'retryCount'
    ] as const;

    /**
     * Normalise `description?` + `page?` (legacy positional form) or an
     * options bag into a uniform options object. Used by every overloaded
     * factory below.
     */
    private static _normaliseFactoryArgs(
        descOrOptions?: string | FactoryOptions,
        page?: Page
    ): FactoryOptions {
        if (typeof descOrOptions === 'object' && descOrOptions !== null) {
            return descOrOptions;
        }
        return {
            description: descOrOptions as string | undefined,
            page
        };
    }

    /**
     * Create a CSWebElement dynamically with CSS selector.
     */
    public static createByCSS(selector: string, description?: string, page?: Page): CSWebElement;
    public static createByCSS(selector: string, options: FactoryOptions): CSWebElement;
    public static createByCSS(selector: string, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        return new CSWebElement({
            css: selector,
            description: opts.description || `Dynamic element: ${selector}`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement dynamically with XPath.
     */
    public static createByXPath(xpath: string, description?: string, page?: Page): CSWebElement;
    public static createByXPath(xpath: string, options: FactoryOptions): CSWebElement;
    public static createByXPath(xpath: string, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        return new CSWebElement({
            xpath: xpath,
            description: opts.description || `Dynamic XPath element`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement dynamically with text. `exact` stays positional
     * (back-compat); the options bag is the 3rd argument.
     */
    public static createByText(text: string, exact?: boolean, description?: string, page?: Page): CSWebElement;
    public static createByText(text: string, exact: boolean | undefined, options: FactoryOptions): CSWebElement;
    public static createByText(text: string, exact: boolean = false, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        // Note: legacy code computes `selector` from `exact` but never uses
        // it (text option is set instead). Preserved for byte-identical
        // behavior — the var is intentionally unused.
        void (exact ? `text="${text}"` : `text=${text}`);
        return new CSWebElement({
            text: text,
            description: opts.description || `Element with text: ${text}`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement dynamically with ID.
     */
    public static createById(id: string, description?: string, page?: Page): CSWebElement;
    public static createById(id: string, options: FactoryOptions): CSWebElement;
    public static createById(id: string, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        return new CSWebElement({
            id: id,
            description: opts.description || `Element with ID: ${id}`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement dynamically with name attribute.
     */
    public static createByName(name: string, description?: string, page?: Page): CSWebElement;
    public static createByName(name: string, options: FactoryOptions): CSWebElement;
    public static createByName(name: string, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        return new CSWebElement({
            name: name,
            description: opts.description || `Element with name: ${name}`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement dynamically with role.
     */
    public static createByRole(role: string, description?: string, page?: Page): CSWebElement;
    public static createByRole(role: string, options: FactoryOptions): CSWebElement;
    public static createByRole(role: string, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        return new CSWebElement({
            role: role,
            description: opts.description || `Element with role: ${role}`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement dynamically with test ID.
     */
    public static createByTestId(testId: string, description?: string, page?: Page): CSWebElement;
    public static createByTestId(testId: string, options: FactoryOptions): CSWebElement;
    public static createByTestId(testId: string, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        return new CSWebElement({
            testId: testId,
            description: opts.description || `Element with testId: ${testId}`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement dynamically with custom options
     * @param options Full ElementOptions object
     * @param page Optional page instance
     */
    public static create(options: ElementOptions, page?: Page): CSWebElement {
        return new CSWebElement(options, page);
    }

    /**
     * Create a CSWebElement from an existing Playwright Locator.
     * Bridge for the AI Step Engine to wrap accessibility-tree-matched locators
     * with framework features (smart waits, retries, self-healing, logging, performance tracking).
     *
     * @param locator - Pre-existing Playwright Locator instance
     * @param description - Human-readable description for logging/reporting
     * @param options - Optional ElementOptions overrides (timeout, retryCount, etc.)
     * @returns CSWebElement that wraps the provided locator
     *
     * @example
     * // Wrap a locator matched by the AI accessibility tree matcher
     * const csElement = CSElementFactory.fromLocator(
     *     matchedElement.locator,
     *     matchedElement.description,
     *     { timeout: 10000, retryCount: 1 }
     * );
     * await csElement.click();
     */
    public static fromLocator(
        locator: any,
        description?: string,
        options?: Partial<ElementOptions>
    ): CSWebElement {
        return new CSWebElement({
            locator,
            description: description || 'AI-matched element',
            ...options
        });
    }

    /**
     * Detect selector type from a selector string
     * @param selector Selector string to analyze
     * @returns Object with selector type and properly formatted value
     */
    private static detectSelectorType(selector: string): { type: string; value: string; option: Partial<ElementOptions> } {
        // Check for explicit type prefix
        if (selector.startsWith('xpath:')) {
            return { type: 'xpath', value: selector.substring(6), option: { xpath: selector.substring(6) } };
        }
        if (selector.startsWith('css:')) {
            return { type: 'css', value: selector.substring(4), option: { css: selector.substring(4) } };
        }
        if (selector.startsWith('text:')) {
            return { type: 'text', value: selector.substring(5), option: { text: selector.substring(5) } };
        }
        if (selector.startsWith('testId:')) {
            return { type: 'testId', value: selector.substring(7), option: { testId: selector.substring(7) } };
        }
        if (selector.startsWith('role:')) {
            return { type: 'role', value: selector.substring(5), option: { role: selector.substring(5) } };
        }

        // Auto-detect based on selector patterns

        // XPath patterns: starts with / or ( or contains [contains( or [text()
        if (
            selector.startsWith('//') ||
            selector.startsWith('/') ||
            selector.startsWith('(//') ||
            selector.includes('[contains(') ||
            selector.includes('[text()') ||
            selector.match(/\/\/[a-z]/i)
        ) {
            return { type: 'xpath', value: selector, option: { xpath: selector } };
        }

        // ID selector: starts with #
        if (selector.startsWith('#') && !selector.includes(' ')) {
            return { type: 'id', value: selector.substring(1), option: { id: selector.substring(1) } };
        }

        // Default to CSS
        return { type: 'css', value: selector, option: { css: selector } };
    }

    /**
     * Create a CSWebElement dynamically with interpolated selector
     * Supports both CSS and XPath templates with automatic type detection
     * @param template Selector template with placeholders (CSS or XPath)
     * @param values Values to interpolate
     * @param description Optional description for logging
     * @param page Optional page instance
     * @example CSWebElement.createWithTemplate('button[data-id="{id}"]', {id: '123'}) // CSS
     * @example CSWebElement.createWithTemplate('//button[@data-id="{id}"]', {id: '123'}) // XPath
     */
    public static createWithTemplate(template: string, values: Record<string, string>, description?: string, page?: Page): CSWebElement;
    public static createWithTemplate(template: string, values: Record<string, string>, options: FactoryOptions): CSWebElement;
    public static createWithTemplate(template: string, values: Record<string, string>, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        let selector = template;
        for (const [key, value] of Object.entries(values)) {
            selector = selector.replace(new RegExp(`\\{${key}\\}`, 'g'), value);
        }

        // Detect selector type and create appropriate element
        const detected = this.detectSelectorType(selector);

        CSReporter.debug(`createWithTemplate: Detected ${detected.type} selector from template: ${template} => ${selector}`);

        return new CSWebElement({
            ...detected.option,
            description: opts.description || `Dynamic templated element (${detected.type}): ${selector}`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create multiple CSWebElements dynamically matching a pattern
     * Supports both CSS and XPath selectors with automatic type detection
     * @param selector Selector that matches multiple elements (CSS or XPath)
     * @param description Optional description for logging
     * @param page Optional page instance
     * @returns Array of CSWebElement instances
     * @example createMultiple('div.item') // CSS
     * @example createMultiple('//div[@class="item"]') // XPath
     */
    public static async createMultiple(selector: string, description?: string, page?: Page): Promise<CSWebElement[]>;
    public static async createMultiple(selector: string, options: FactoryOptions): Promise<CSWebElement[]>;
    public static async createMultiple(selector: string, descOrOptions?: string | FactoryOptions, page?: Page): Promise<CSWebElement[]> {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        if (!CSBrowserManager) {
            CSBrowserManager = require('../browser/CSBrowserManager').CSBrowserManager;
        }
        const pageInstance = opts.page || CSBrowserManager.getInstance().getPage();

        // Detect selector type
        const detected = this.detectSelectorType(selector);
        CSReporter.debug(`createMultiple: Detected ${detected.type} selector: ${selector}`);

        // Get count using proper locator syntax
        let locatorString = selector;
        if (detected.type === 'xpath') {
            locatorString = `xpath=${detected.value}`;
        }

        // If a frame context is supplied, scope the count + per-element
        // locators to the resolved FrameLocator chain.
        const queryRoot: any = opts.frame
            ? CSFrameResolver.buildContext(pageInstance, opts.frame)
            : pageInstance;

        const count = await queryRoot.locator(locatorString).count();
        const elements: CSWebElement[] = [];

        // Create elements using native Playwright nth() for proper indexing
        for (let i = 0; i < count; i++) {
            const element = new CSWebElement({
                ...detected.option,
                description: `${opts.description || 'Dynamic element'} [${i + 1}]`,
                frame: opts.frame,
                alternativeLocators: opts.alternativeLocators,
                timeout: opts.timeout,
                selfHeal: opts.selfHeal,
                retryCount: opts.retryCount
            }, opts.page);

            // Set the locator to use nth() instead of CSS pseudo-selectors
            (element as any).locator = queryRoot.locator(locatorString).nth(i);

            elements.push(element);
        }

        CSReporter.info(`createMultiple: Found ${count} elements matching ${detected.type} selector`);
        return elements;
    }

    /**
     * Create a CSWebElement for a table cell dynamically
     * @param tableSelector CSS selector for the table
     * @param row Row number (1-indexed)
     * @param column Column number (1-indexed)
     * @param description Optional description for logging
     * @param page Optional page instance
     */
    public static createTableCell(tableSelector: string, row: number, column: number, description?: string, page?: Page): CSWebElement;
    public static createTableCell(tableSelector: string, row: number, column: number, options: FactoryOptions): CSWebElement;
    public static createTableCell(tableSelector: string, row: number, column: number, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        const cellSelector = `${tableSelector} tbody tr:nth-child(${row}) td:nth-child(${column})`;
        return new CSWebElement({
            css: cellSelector,
            description: opts.description || `Table cell [${row}, ${column}]`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement for a form field by label.
     * `fieldType` stays positional for back-compat.
     */
    public static createByLabel(labelText: string, fieldType?: string, description?: string, page?: Page): CSWebElement;
    public static createByLabel(labelText: string, fieldType: string | undefined, options: FactoryOptions): CSWebElement;
    public static createByLabel(labelText: string, fieldType: string = 'input', descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        const selector = `label:has-text("${labelText}") ~ ${fieldType}, label:has-text("${labelText}") ${fieldType}`;
        return new CSWebElement({
            css: selector,
            description: opts.description || `${fieldType} field with label: ${labelText}`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement chain for nested elements.
     */
    public static createChained(selectors: string[], description?: string, page?: Page): CSWebElement;
    public static createChained(selectors: string[], options: FactoryOptions): CSWebElement;
    public static createChained(selectors: string[], descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        const chainedSelector = selectors.join(' ');
        return new CSWebElement({
            css: chainedSelector,
            description: opts.description || `Chained element: ${chainedSelector}`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement with filters. `filters` stays positional.
     */
    public static createWithFilter(baseSelector: string, filters: {
        hasText?: string;
        hasNotText?: string;
        visible?: boolean;
        enabled?: boolean;
    }, description?: string, page?: Page): CSWebElement;
    public static createWithFilter(baseSelector: string, filters: {
        hasText?: string;
        hasNotText?: string;
        visible?: boolean;
        enabled?: boolean;
    }, options: FactoryOptions): CSWebElement;
    public static createWithFilter(baseSelector: string, filters: {
        hasText?: string;
        hasNotText?: string;
        visible?: boolean;
        enabled?: boolean;
    }, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        let selector = baseSelector;

        if (filters.hasText) {
            selector += `:has-text("${filters.hasText}")`;
        }
        if (filters.hasNotText) {
            selector += `:not(:has-text("${filters.hasNotText}"))`;
        }
        if (filters.visible !== undefined) {
            selector += filters.visible ? ':visible' : ':hidden';
        }
        if (filters.enabled !== undefined) {
            selector += filters.enabled ? ':enabled' : ':disabled';
        }

        return new CSWebElement({
            css: selector,
            description: opts.description || `Filtered element: ${selector}`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);
    }

    /**
     * Create a CSWebElement for nth match of a selector. `index` stays positional.
     */
    public static createNth(selector: string, index: number, description?: string, page?: Page): CSWebElement;
    public static createNth(selector: string, index: number, options: FactoryOptions): CSWebElement;
    public static createNth(selector: string, index: number, descOrOptions?: string | FactoryOptions, page?: Page): CSWebElement {
        const opts = CSElementFactory._normaliseFactoryArgs(descOrOptions, page);
        if (!CSBrowserManager) {
            CSBrowserManager = require('../browser/CSBrowserManager').CSBrowserManager;
        }
        const pageInstance = opts.page || CSBrowserManager.getInstance().getPage();

        // Detect selector type
        const detected = this.detectSelectorType(selector);
        CSReporter.debug(`createNth: Detected ${detected.type} selector for index ${index}: ${selector}`);

        // Get proper locator string
        let locatorString = selector;
        if (detected.type === 'xpath') {
            locatorString = `xpath=${detected.value}`;
        }

        // Scope to frame context if supplied.
        const queryRoot: any = opts.frame
            ? CSFrameResolver.buildContext(pageInstance, opts.frame)
            : pageInstance;

        // Create element with nth() locator
        const element = new CSWebElement({
            ...detected.option,
            description: opts.description || `${selector} [index: ${index}]`,
            frame: opts.frame,
            alternativeLocators: opts.alternativeLocators,
            timeout: opts.timeout,
            selfHeal: opts.selfHeal,
            retryCount: opts.retryCount
        }, opts.page);

        // Set the locator to use nth() instead of relying on CSS pseudo-selectors
        (element as any).locator = queryRoot.locator(locatorString).nth(index);

        return element;
    }
}

/** A CSS string value (inside "…"). */
function cssString(v: string): string {
    return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** An id as a selector: #id when it is a plain name, else [id="…"] (ids with dots, colons, spaces…). */
function idSelector(id: string): string {
    return /^[A-Za-z_][\w-]*$/.test(id) ? `#${id}` : `[id="${cssString(id)}"]`;
}

/** Class names (separated by spaces) as a selector: an element with all of them. */
function classSelector(classes: string): string {
    return classes.trim().split(/\s+/).filter(Boolean).map((c) => `[class~="${cssString(c.replace(/^\./, ''))}"]`).join('');
}
