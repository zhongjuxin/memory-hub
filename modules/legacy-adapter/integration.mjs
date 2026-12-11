// The coordinator owns Panel app.ts. Call this BEFORE static/catch-all routes.
// import { registerLegacyCompatibility } from '../../../../legacy-adapter/adapter.mjs';
// registerLegacyCompatibility(app, explicitCandidateCompatibilityConfig);
// For standalone mode: node cli.mjs --candidate-config /absolute/0600.candidate.json
// No production registration, original root rewrite, env discovery or config fallback.
export const registration = Object.freeze({
  hook: "import { registerLegacyCompatibility } from '../../../../legacy-adapter/adapter.mjs';\nregisterLegacyCompatibility(app, explicitCandidateCompatibilityConfig);",
  placement: 'work/modules/panel/src/panel/http/app.ts: after app creation, BEFORE static/catch-all registration; coordinator only; never mount on original production app',
  configuration: {
    profile: 'candidate-team-only', legacyPolicy: 'strict-conflict', acknowledgeContractDifferences: true,
    coreOrigin: 'http://127.0.0.1:18081', panelOrigin: 'http://127.0.0.1:18082', proxyOrigin: 'http://127.0.0.1:18083',
    serviceId: 'default', serviceKey: 'SUPPLY_EXPLICIT_CANDIDATE_SERVICE_CREDENTIAL_SERVER_SIDE_ONLY',
    teamId: 'SUPPLY_SYNTHETIC_CANDIDATE_TEAM_ID', agentId: 'SUPPLY_SYNTHETIC_CANDIDATE_AGENT_ID',
    assetId: 'chat_memory-SUPPLY_SYNTHETIC_CANDIDATE_TEAM_ID-SUPPLY_SYNTHETIC_CANDIDATE_AGENT_ID',
    modelAllowlist: ['synthetic-compat-model'], defaultModel: 'synthetic-compat-model',
    proxyProfile: 'native-own-scope-single-injection', proxyChatPath: '/pi/default/v1/chat/completions',
    socketPath: '/absolute/candidate-only/legacy.candidate.sock'
  },
  safeDefault: 'Production unchanged. strict-conflict remains409 ingest and501 raw L0. Explicit reviewed-candidate-v1 selects authorized HTTP202 candidate ingest with independent review; new reviewed-only L0 and merged published L1. Real integration/type/build/restore remain pending. No personal routing.',
  alternatives: {
    A: { decision: 'Use explicit /candidate/team/v1 own-subject native contract, do not register production /memory/v1', semantics: 'L0-only native write; asynchronous reviewed L1; own-subject search; native Proxy capture/usage. NOT legacy compatibility.' },
    B: { decision: 'Explicit additional approval required for native constrained shared-read and synchronous published import/receipts', prerequisites: ['native user-key + membership + asset ACL on each shared-read, no body impersonation', 'transactional legacy id/receipt preservation and published L0/L1 native import', 'legacy no-capture Proxy profile with single authorized shared recall and exact headers/errors', 'strict diff all PASS before any original route switch', 'approved synthetic migration rehearsal and no personal history access'], implemented: false }
  },
  legacyNoCaptureProfile: { proxyProfile: 'legacy-no-capture-single-injection', requiredCandidateProxyConfig: { tdai: { enabled:false, memory:{enabled:false,inject:false,writeL0:false,recallL1:false,injectL2L3:false} }, sessionInit:{enabled:false}, injection:{enabled:false}, extraction:{enabled:false,extractors:[]}, storage:{enabled:false}, budgetGuard:{enabled:true,audit:{dataRoot:'EXPLICIT_SYNTHETIC_DATA_ROOT',relativePath:'budget/attempts.jsonl'}} }, modelAttemptRoutes:['/v3/compat/legacy/model-attempt/claim','/v3/compat/legacy/model-attempt/complete'], receiptSemantics:'SQLite persisted CLAIMED is UNKNOWN/no-replay; completion is immutable CAS; no L0/L1/capture; native service and original user key both required', status:'SOURCE_PLUS_G130_DIAGNOSTIC_NOT_FINAL' },
  nativeReadHook: { route: '/v3/compat/legacy/published/query', auth: 'configured service credential plus original verified user key; current membership/epoch/team asset ACL on every request', publishedSource: 'exact current L1 record from approved native worker upsertL1 or replaceL1Atomic operation; raw L0 source IDs do not authorize full transcript', backend: 'SQLite only; others 501', status: 'G130_DIAGNOSTIC_PASS_NONFINAL_SOURCE_DRIFT' },
  teamReadonly: { panelRoute:'/api/v1/legacy-team/:action', actions:['team-list','team-get','members','team-assets','layer','search'], registration:'panel/src/panel/http/app.ts narrow import+registration after existing auth/meta routes', identity:'cookie-only current verifySession; original session key forwarded to Core; no header-identity fallback', publishedData:'Core published L1 query only; L0 explicit501', ui:'member and memory tables, search/pagination/empty/error; no management controls; GUI NOT_RUN', evidence:'team-readonly-b-20261028 182/182 diagnostic checks, NONFINAL adjacent source drift' },
  reviewedIngestProfile: { legacyPolicy:'reviewed-candidate-v1', decision:'D3=A explicitly authorized', submit:'/memory/v1/ingest', query:'/memory/v1/ingest/candidate/get', review:'/memory/v1/ingest/candidate/review', required:'stable idempotency_key; independent reviewer/admin, no self-review, expected_version and review operation_id', initial:'HTTP202 pending/version1/no published IDs', oldPublishedData:'unchanged; no migration', status:'IMPLEMENTED_LIGHTWEIGHT_TESTED_NOT_HTTP_ACCEPTED' },
  missingGates: ['LEGACY_REVIEWED_INGEST_REAL_AUTH_TYPE_BUILD_RESTORE', 'L0_INDEPENDENT_PUBLICATION_AUTHORITY', 'LEGACY_ID_RECEIPT_MIGRATION_NOT_AUTHORIZED', 'OPTIONAL_RECALL_MODEL_SYNTHESIS', 'TEAM_PAGE_BROWSER_GUI_NOT_RUN', 'UNIFIED_SOURCE_FREEZE_FINAL_RERUN']
});
