/** Request-local current Core head proof for synchronous native page readers. */
import {AsyncLocalStorage} from 'node:async_hooks';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {CoreAclError} from '../middleware/core-acl.js';
import type {PublishedAsset} from './page-revision-store.js';
const current=new AsyncLocalStorage<Map<string,PublishedAsset>>();
export function withPageProjectionAuthority<T>(work:()=>Promise<T>):Promise<T>{return current.run(new Map(),work);}
export function recordPageProjectionAuthority(project:string,asset:PublishedAsset):void{current.getStore()?.set(project,asset);}
export function assertCurrentPageProjection(project:string):void{
 const path=join(project,'.llm-wiki','published-revisions','active.json');if(!existsSync(path))return;
 const asset=current.getStore()?.get(project);if(!asset)throw new CoreAclError(503,'CURRENT_PAGE_AUTHORITY_REQUIRED');
 let active:{content_ref:string|null};try{active=JSON.parse(readFileSync(path,'utf8'));}catch{throw new CoreAclError(503,'PAGE_PROJECTION_RECEIPT_INVALID');}
 if((asset.content_ref??null)!==active.content_ref)throw new CoreAclError(503,'APPROVED_HEAD_PROJECTION_MISMATCH');
}
