// F3 typecheck shim. The COS storage backend is an explicit non-selected
// build boundary: factory.ts guards the dynamic import and fails with a clear
// "not available in this build" error at runtime. Harness-only; deliberately
// any-typed because no local implementation exists (D2: local backend selected).
export declare const CosStorageBackend: any;
