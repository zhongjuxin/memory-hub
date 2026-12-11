/**
 * Shared parser for the optional wiki graph-expansion parameters.
 *
 * The direct /v3/wiki/search route and the public tools route must accept the
 * exact same shape; when one path used its own copies (or a forwarder wrapped
 * them in a `graph` object) the parameter was silently dropped and the caller
 * received pure-BM25 results while believing hop/decay/minScore applied.
 */
export interface WikiSearchGraphParams {
  hop?: number;
  decay?: number;
  minScore?: number;
}

export type WikiSearchGraphParamsResult =
  | { ok: true; params: WikiSearchGraphParams }
  | { ok: false; message: string };

export function parseWikiSearchGraphParams(body: Record<string, unknown>): WikiSearchGraphParamsResult {
  let hop: number | undefined;
  if (body.hop !== undefined) {
    if (typeof body.hop !== "number" || !Number.isInteger(body.hop) || body.hop < 0 || body.hop > 5) {
      return { ok: false, message: "hop must be an integer in 0..5" };
    }
    hop = body.hop;
  }

  let decay: number | undefined;
  if (body.decay !== undefined) {
    if (typeof body.decay !== "number" || body.decay < 0 || body.decay > 1 || Number.isNaN(body.decay)) {
      return { ok: false, message: "decay must be a number in 0..1" };
    }
    decay = body.decay;
  }

  let minScore: number | undefined;
  if (body.minScore !== undefined) {
    if (typeof body.minScore !== "number" || body.minScore < 0 || Number.isNaN(body.minScore)) {
      return { ok: false, message: "minScore must be a non-negative number" };
    }
    minScore = body.minScore;
  }

  return { ok: true, params: { hop, decay, minScore } };
}
