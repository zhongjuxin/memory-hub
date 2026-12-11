import type { TrustedWorkerContext } from "./trusted-worker.js";
import { workerAuthority } from "./worker-candidates.js";
import type { MetadataService } from "../../metadata/service/metadata-service.js";

/** An enqueue failure is durable and can be retried without replaying L0 or a model. */
export async function dispatchCapturedWorker(meta:MetadataService,ctx:TrustedWorkerContext,sourceIds:string[],rounds:number,notify:(ctx:TrustedWorkerContext,rounds:number)=>Promise<void>):Promise<void> {
  const {db}=workerAuthority(meta);
  db.exec("CREATE TABLE IF NOT EXISTS f2_worker_dispatch(id TEXT PRIMARY KEY,document_json TEXT NOT NULL,state TEXT NOT NULL)");
  const id=`dispatch:${ctx.grantId}`;
  db.prepare("INSERT INTO f2_worker_dispatch VALUES(?,?,'pending') ON CONFLICT(id) DO NOTHING").run(id,JSON.stringify({context:ctx,sourceIds,rounds}));
  const row=db.prepare("SELECT state FROM f2_worker_dispatch WHERE id=?").get(id) as {state:string};
  if(row.state!=="pending")return;
  await meta.putOperationReceipt(`worker-input:${ctx.grantId}`,JSON.stringify(sourceIds));
  await notify(ctx,rounds);
  db.prepare("UPDATE f2_worker_dispatch SET state='sent' WHERE id=?").run(id);
}
export async function recoverWorkerDispatch(meta:MetadataService,notify:(ctx:TrustedWorkerContext,rounds:number)=>Promise<void>):Promise<number> {
  const {db}=workerAuthority(meta);db.exec("CREATE TABLE IF NOT EXISTS f2_worker_dispatch(id TEXT PRIMARY KEY,document_json TEXT NOT NULL,state TEXT NOT NULL)");
  let count=0;
  for(const row of db.prepare("SELECT document_json FROM f2_worker_dispatch WHERE state='pending'").all() as Array<{document_json:string}>) {
    const value=JSON.parse(row.document_json);await dispatchCapturedWorker(meta,value.context,value.sourceIds,value.rounds,notify);count++;
  }
  return count;
}
