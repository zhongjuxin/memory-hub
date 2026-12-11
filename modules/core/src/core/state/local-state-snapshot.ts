import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export function readLocalStateSnapshot(file: string): any | null {
  if (!fs.existsSync(file)) return null;
  const envelope = JSON.parse(fs.readFileSync(file,"utf8"));
  const bytes = JSON.stringify(envelope.state);
  if (envelope.version!==1 || envelope.sha256!==createHash("sha256").update(bytes).digest("hex")) throw new Error("WORKER_STATE_SNAPSHOT_CORRUPT");
  return envelope.state;
}
export function writeLocalStateSnapshot(file: string, state: unknown): void {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const bytes=JSON.stringify(state);
  const tmp=`${file}.${process.pid}.tmp`;
  const fd=fs.openSync(tmp,"w",0o600);
  try {fs.writeFileSync(fd,JSON.stringify({version:1,sha256:createHash("sha256").update(bytes).digest("hex"),state}));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fs.renameSync(tmp,file);
  const dir=fs.openSync(path.dirname(file),"r");try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}
}
