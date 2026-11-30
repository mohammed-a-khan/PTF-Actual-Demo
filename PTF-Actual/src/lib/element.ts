/**
 * CS Playwright Test Framework - Element Entry Point
 *
 * Only exports element-specific modules
 *
 * @example
 * import { CSWebElement, CSElementFactory } from '@mdakhan.mak/cs-playwright-test-framework/element';
 */

// Element Core Classes
export { CSWebElement, CSElementFactory } from '../element/CSWebElement';
export type { FrameSelector, ElementOptions } from '../element/CSWebElement';
export { CSElementResolver } from '../element/CSElementResolver';
export { parseRoleSelector } from '../element/CSRoleSelector';
export type { ParsedRoleSelector } from '../element/CSRoleSelector';
