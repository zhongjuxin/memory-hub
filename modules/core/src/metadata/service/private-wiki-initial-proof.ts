/** Native Knowledge producer attestation. Never trust a key or issuer supplied in JSON. */
import { verify, type KeyObject } from 'node:crypto';
export interface InitialPublicationProof { key_id:string; payload:string; signature:string }
export interface InitialPublicationClaim {
 domain:'f2.private-wiki.initial-publication.v1'; phase:'staged'|'fenced';
 service_id:string; team_id:string; owner_user_id:string; auth_epoch:number; original_key_sha256:string;
 asset_id:string; stage_id:string; head_sha256:string; content_ref:string; expected_parent_ref:string|null;
 expected_version:number; expected_wiki_version:number; initial_owner_publish:true;
 reservation_nonce:string; submit_operation_id:string; operation_id:string; fence_sha256:string|null;
}
/** Expected object is built from authoritative caller/asset/reservation, not proof JSON. */
export function verifyInitialPublicationProof(proof:InitialPublicationProof|undefined,expected:InitialPublicationClaim,keys:ReadonlyMap<string,KeyObject>|undefined):void {
 if(!proof||!keys||!keys.size||!/^[A-Za-z0-9._-]{1,80}$/.test(proof.key_id))throw Error('NATIVE_INITIAL_PROOF_REQUIRED');
 const key=keys.get(proof.key_id);
 if(!key||key.type!=='public'||key.asymmetricKeyType!=='ed25519'||proof.payload!==JSON.stringify(expected)||!/^\S{86}==$/.test(proof.signature))throw Error('NATIVE_INITIAL_PROOF_INVALID');
 const signature=Buffer.from(proof.signature,'base64');
 if(signature.length!==64||signature.toString('base64')!==proof.signature||!verify(null,Buffer.from(proof.payload),key,signature))throw Error('NATIVE_INITIAL_PROOF_INVALID');
}
