/**
 * CS Playwright Test Framework - API Testing Entry Point
 *
 * Only exports API-specific modules
 *
 * @example
 * import { CSAPIClient, CSAPIExecutor } from '@mdakhan.mak/cs-playwright-test-framework/api';
 */

// API Core
export { CSAPIRunner } from '../api/CSAPIRunner';
export { CSAPIValidator } from '../api/CSAPIValidator';
export { CSAPIExecutor } from '../api/CSAPIExecutor';
export { CSAPIClient } from '../api/CSAPIClient';
export * from '../api/types/CSApiTypes';

// API Client & Utilities
export { CSHttpClient } from '../api/client/CSHttpClient';
export { CSRequestBuilder } from '../api/client/CSRequestBuilder';
export { CSResponseParser } from '../api/client/CSResponseParser';
export { CSConnectionPool } from '../api/client/CSConnectionPool';
export { CSRetryHandler } from '../api/client/CSRetryHandler';
export { CSProxyManager } from '../api/client/CSProxyManager';
export { CSAuthenticationHandler } from '../api/client/CSAuthenticationHandler';

// API Context Management
export { CSApiContext } from '../api/context/CSApiContext';
export { CSApiContextManager } from '../api/context/CSApiContextManager';
export { CSApiChainContext, CSApiChainManager, chainManager } from '../api/context/CSApiChainContext';

// API Authentication
export { CSOAuth2Handler } from '../api/auth/CSOAuth2Handler';
export { CSAWSSignatureHandler } from '../api/auth/CSAWSSignatureHandler';
export { CSCertificateManager } from '../api/auth/CSCertificateManager';
export { CSPingAuthHandler, CSPingAuthManager, pingAuthManager } from '../api/auth/CSPingAuthHandler';
export type { CSPingAuthConfig, CSPingToken, PingProductType, PingGrantType, PingTokenAuthMethod } from '../api/auth/CSPingAuthHandler';

// API Templates & Placeholders
export { CSPlaceholderResolver } from '../api/templates/CSPlaceholderResolver';
export { CSRequestTemplateEngine } from '../api/templates/CSRequestTemplateEngine';
export { CSTemplateCache } from '../api/templates/CSTemplateCache';

// API Validators
export { CSStatusCodeValidator } from '../api/validators/CSStatusCodeValidator';
export { CSHeaderValidator } from '../api/validators/CSHeaderValidator';
export { CSBodyValidator } from '../api/validators/CSBodyValidator';
export { CSSchemaValidator } from '../api/validators/CSSchemaValidator';
export { CSRegexValidator } from '../api/validators/CSRegexValidator';
export { CSCustomValidator } from '../api/validators/CSCustomValidator';
export { CSResponseTimeValidator } from '../api/validators/CSResponseTimeValidator';
export { CSJSONPathValidator } from '../api/validators/CSJSONPathValidator';
export { CSJsonPath } from '../api/utils/CSJsonPath';
export type { CSJsonPathResult } from '../api/utils/CSJsonPath';
export { CSXMLValidator } from '../api/validators/CSXMLValidator';

// SOAP Testing
export { CSSoapClient } from '../api/soap/CSSoapClient';
export { CSSoapSecurityHandler } from '../api/soap/CSSoapSecurityHandler';
export { CSXmlValidator } from '../api/soap/CSXmlValidator';
export { CSXmlParser } from '../api/soap/CSXmlParser';
export { CSSoapEnvelopeBuilder } from '../api/soap/CSSoapEnvelopeBuilder';

// API Comparison & Matching
export { CSRecordMatcher } from '../api/comparison/CSRecordMatcher';
export { CSFieldMapper } from '../api/comparison/CSFieldMapper';

// NEW: API Testing Enhancements - Java Framework Migration
// Payload Loading & Template Processing
export { CSPayloadLoader } from '../api/utils/CSPayloadLoader';
export { CSTemplateProcessor } from '../api/utils/CSTemplateProcessor';

// Pattern Validation
export { CSPatternValidator, PatternValidationResult } from '../api/validators/CSPatternValidator';

// Polling Engine
export { CSPollingEngine, PollingOptions, PollingResult } from '../api/utils/CSPollingEngine';

// Response Comparison
export { CSResponseComparator, ComparisonOptions, ComparisonResult, Difference } from '../api/utils/CSResponseComparator';

// API mocks (a service answering from a .mock.json definition, with faults)
export { startMock, mockFromOpenApi, mockProblems } from '../api/mock/CSApiMock';
export type { MockDefinition, MockRoute, MockFault, MockFaultKind, MockLogEntry, RunningMock } from '../api/mock/CSApiMock';
